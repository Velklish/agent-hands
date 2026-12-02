import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, rmdirSync, readdirSync, statSync, lstatSync, chmodSync, closeSync, fstatSync, mkdtempSync, readSync, renameSync, } from 'node:fs';
import path from 'node:path';
import { sha256, toPosix, writeAtomic, isInnerRelPath } from './fs.js';
const entryId = ({ dev, ino }) => `${dev}:${ino}`;
function sameDirectory(current, before) {
    return !!current && current.isDirectory() && current.dev === before.dev && current.ino === before.ino;
}
function cleanParentStage(prune, published) {
    const stage = prune?.stage;
    if (!prune || !stage)
        return;
    try {
        if (!sameDirectory(lstatSync(stage.path, { bigint: true }), stage))
            return;
        if (published)
            for (const { backup, entry } of prune.moves) {
                try {
                    if (sameDirectory(lstatSync(backup, { bigint: true }), entry))
                        rmdirSync(backup);
                }
                catch {
                    // Keep a staged directory if it is no longer empty.
                }
            }
        rmdirSync(stage.path);
    }
    catch {
        // Keep an incomplete rollback's staging available for recovery.
    }
}
function matchesImage(file, image) {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!image)
        return !stat;
    if (!stat?.isFile() || stat.nlink !== 1n || (image.mode !== null && (stat.mode & 4095n) !== BigInt(image.mode)))
        return false;
    if (image.id !== undefined && entryId(stat) !== image.id)
        return false;
    const fd = 'kind' in image ? image.fd : undefined;
    if (fd === undefined)
        return readFileSync(file).equals(image.bytes);
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== BigInt(image.bytes.length))
        return false;
    const content = Buffer.alloc(image.bytes.length);
    for (let offset = 0; offset < content.length;) {
        const read = readSync(fd, content, offset, content.length - offset, offset);
        if (!read)
            return false;
        offset += read;
    }
    return content.equals(image.bytes);
}
const messages = {
    edited: (rel) => `${rel}: edited output is no longer safe to replace or remove`,
    outside: (paths) => `Output escapes the root: ${paths.map(({ rel }) => rel).join(', ')}`,
    collision: (paths) => `Output collision: ${paths.map(({ rel, a, b }) => `${rel} (${a ?? '?'} / ${b ?? '?'})`).join(', ')}`,
    conflict: (paths) => `Output conflict: ${paths.join(', ')}`,
    nested: (file, source, child, other) => `Output collision: ${file} (${source ?? '?'}) is a file and a parent of ${child} (${other ?? '?'})`,
};
const EXEC_BITS = 0o111;
export function* copyEntries(srcAbs, destRel, options = {}) {
    const { origin = null, regularOnly, skipped } = options;
    for (const e of readdirSync(srcAbs, { withFileTypes: true })) {
        if (e.name === '.git' || e.name === '.DS_Store' || (e.name === '__pycache__' && e.isDirectory()))
            continue;
        const src = path.join(srcAbs, e.name);
        const rel = toPosix(path.join(destRel, e.name));
        if (e.isDirectory())
            yield* copyEntries(src, rel, options);
        else if (e.isFile())
            yield { src, rel, origin };
        else {
            if (regularOnly)
                throw new Error(`${src}: expected a regular supporting file`);
            skipped?.({ src, rel, origin, symbolic: e.isSymbolicLink() });
        }
    }
}
export class Writer {
    replacedFiles = new Set();
    replacedDirs = new Set();
    released = new Set();
    createdDirs = new Set();
    #pendingParents;
    #ownershipWrites;
    #ownershipReadFds = new Set();
    stagedParents = new Map();
    constructor(root, ownership, { adopt = false, protectEdits = true, artifacts, text = messages, preserveExecuteBits = false, reject = (message) => { throw new Error(message); }, atomicWrite = writeAtomic, } = {}) {
        this.root = root;
        this.adopt = adopt;
        this.old = ownership;
        this.#configuration = { protectEdits, artifacts, text, reject, atomicWrite, preserveExecuteBits };
        this.staged = [];
        this.conflicts = [];
        this.collisions = [];
        this.outside = [];
        this.stagedRel = new Map();
        this.files = Object.create(null);
        this.written = [];
        this.updated = [];
        this.overwrittenEdits = [];
        this.adopted = [];
        this.execFiles = new Set();
    }
    #configuration;
    #group(rel) { return this.#configuration.artifacts?.group(rel); }
    stage(relPath, content, { origin = null, adopt = false, mode = null, conflictHint = null } = {}) {
        const rel = toPosix(relPath);
        if (!isInnerRelPath(rel)) {
            this.outside.push({ rel, origin });
            return;
        }
        const abs = path.join(this.root, relPath);
        const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
        const newHash = sha256(buf);
        const prev = this.stagedRel.get(rel);
        if (prev) {
            if (prev.hash !== newHash)
                this.collisions.push({ rel, a: prev.origin, b: origin });
            return;
        }
        const nested = this.stagedParents.get(rel);
        if (nested)
            this.#rejectNested(rel, origin, nested, this.stagedRel.get(nested)?.origin);
        for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) {
            const file = this.stagedRel.get(dir);
            if (file)
                this.#rejectNested(dir, file.origin, rel, origin);
            if (this.stagedParents.has(dir))
                break;
            this.stagedParents.set(dir, rel);
        }
        this.stagedRel.set(rel, { hash: newHash, origin });
        const oldHash = Object.hasOwn(this.old.files, rel) ? this.old.files[rel] : undefined;
        const diskHash = existsSync(abs) && !this.replacedDirs.has(rel)
            && !(this.#group(rel) && lstatSync(abs).isDirectory()) ? sha256(readFileSync(abs)) : null;
        if (this.#configuration.protectEdits && !adopt && oldHash && diskHash !== null && diskHash !== oldHash && diskHash !== newHash) {
            this.conflicts.push(this.#configuration.text.edited(rel, 'write'));
            return;
        }
        if (diskHash !== null && !oldHash && diskHash !== newHash) {
            if (!this.adopt && !adopt) {
                this.conflicts.push(conflictHint ? `${rel} — ${conflictHint}` : rel);
                return;
            }
            this.adopted.push(rel);
        }
        this.staged.push({ rel, abs, buf, newHash, oldHash, diskHash, mode });
    }
    #rejectNested(file, source, child, other) {
        return this.#configuration.reject(this.#configuration.text.nested(file, source, child, other));
    }
    copyDir(srcAbs, destRel, options = {}) {
        for (const file of copyEntries(srcAbs, destRel, options))
            this.copyFile(file);
    }
    copyFile({ src, rel, origin }) {
        const execAtSource = (statSync(src).mode & EXEC_BITS) !== 0;
        this.stage(rel, readFileSync(src), { origin, mode: execAtSource ? EXEC_BITS : this.#configuration.preserveExecuteBits ? null : 0 });
    }
    removeOutput(file) {
        rmSync(file);
        this.#ownershipWrites?.set(file, null);
    }
    async transaction(extraPaths, apply, { commitBindings, atomic, checkRollbackPath } = {}) {
        const root = path.resolve(this.root);
        const prunePathCheck = process.platform !== 'win32' ? checkRollbackPath : undefined;
        const parentOptions = { bigint: true, throwIfNoEntry: false };
        const initialRootEntry = prunePathCheck ? lstatSync(root, parentOptions) : undefined;
        const readParent = (dir) => {
            const entry = lstatSync(dir, parentOptions);
            if (dir !== root || !entry)
                return entry;
            // The public writer accepts a symlink root. Check the link before looking up its target.
            if (initialRootEntry && (entry.isSymbolicLink() !== initialRootEntry.isSymbolicLink()
                || entryId(entry) !== entryId(initialRootEntry)))
                return undefined;
            return entry.isSymbolicLink() ? statSync(dir, parentOptions) : entry;
        };
        function* parentsOf(abs) {
            for (let dir = path.dirname(abs); dir === root || isInnerRelPath(path.relative(root, dir)); dir = path.dirname(dir)) {
                yield dir;
                if (dir === root)
                    break;
            }
        }
        const dirs = [...this.replacedDirs].map(rel => {
            const abs = path.join(this.root, rel);
            const stat = process.platform !== 'win32' || checkRollbackPath
                ? lstatSync(abs, { bigint: true }) : undefined;
            const mode = process.platform !== 'win32' && stat ? Number(stat.mode & 4095n) : null;
            return { rel: toPosix(path.relative(root, abs)), abs, mode, id: stat?.isDirectory() ? entryId(stat) : undefined };
        }).sort((a, b) => a.abs.split(path.sep).length - b.abs.split(path.sep).length);
        const paths = new Set([...this.staged.map((s) => s.rel), ...Object.keys(this.old.files).filter(rel => !this.released.has(rel)), ...extraPaths]);
        const saved = [...paths].filter((rel) => !this.#group(rel) && isInnerRelPath(rel)).map((rel) => {
            const abs = path.join(this.root, rel);
            const stat = existsSync(abs) ? lstatSync(abs, { bigint: true }) : undefined;
            const mode = process.platform !== 'win32' && stat?.isFile() ? Number(stat.mode & 4095n) : null;
            const id = prunePathCheck && stat?.isFile() ? entryId(stat) : undefined;
            return { rel, abs, bytes: stat && !this.replacedDirs.has(rel) ? readFileSync(abs) : null, mode, id };
        });
        const initialParents = new Map();
        if (checkRollbackPath)
            for (const { abs } of [...dirs, ...saved]) {
                for (const dir of parentsOf(abs)) {
                    if (initialParents.has(dir))
                        break;
                    try {
                        const current = readParent(dir);
                        initialParents.set(dir, current?.isDirectory() ? entryId(current) : undefined);
                    }
                    catch {
                        // A planned output can replace a file with a directory tree.
                        initialParents.set(dir, undefined);
                    }
                }
            }
        this.commitBindings = commitBindings;
        this.deferred = true;
        const writes = checkRollbackPath ? (this.#ownershipWrites = new Map()) : undefined;
        if (writes) {
            // Include lookup spellings that may resolve to a directory created by this transaction.
            for (const dir of initialParents.keys())
                writes.set(dir, undefined);
            for (const { abs } of dirs)
                writes.set(abs, undefined);
        }
        this.#pendingParents = prunePathCheck
            ? { dirs: new Map(), moves: [], base: atomic?.stagingDir ?? this.root, checkPath: prunePathCheck }
            : undefined;
        const pendingParents = this.#pendingParents;
        let applied = false;
        let result;
        try {
            result = await apply();
            applied = true;
        }
        catch (error) {
            this.sources?.rollback();
            this.layout?.rollback();
            const conflicts = new Set();
            const conflictingOutputs = new Set();
            const blockedParents = new Set(pendingParents?.moves
                .filter(move => !move.verified).map(move => entryId(move.original)));
            const replacedDirIds = new Map(dirs.map(({ abs, id }) => [abs, id]));
            const replacedById = new Map(dirs.filter(dir => dir.id !== undefined).map(({ abs, id }) => [id, abs]));
            const restoredParentIds = new Map();
            const recordConflict = (rel, abs) => {
                conflicts.add(rel);
                const expected = writes?.get(abs);
                for (const file of expected?.kind === 'directory' ? expected.paths : [abs]) {
                    conflictingOutputs.add(file);
                    const id = replacedDirIds.get(file);
                    if (id !== undefined)
                        blockedParents.add(id);
                }
            };
            const matchesParent = (dir, original, expected = original) => {
                if (blockedParents.has(original))
                    return false;
                try {
                    const current = readParent(dir);
                    if (current?.isDirectory() && entryId(current) === expected)
                        return true;
                }
                catch {
                    // An inaccessible parent is unsafe to restore through.
                }
                blockedParents.add(original);
                return false;
            };
            const unchangedParents = (abs) => {
                if (!pendingParents && !conflictingOutputs.size)
                    return true;
                let unchanged = true;
                for (const dir of parentsOf(abs)) {
                    const before = pendingParents?.dirs.get(dir);
                    const prunedId = before && entryId(before);
                    if (prunedId !== undefined && !matchesParent(dir, prunedId))
                        unchanged = false;
                    const original = initialParents.get(dir);
                    if (conflictingOutputs.has(dir) || (original !== undefined && blockedParents.has(original))) {
                        unchanged = false;
                        continue;
                    }
                    if (!prunePathCheck || original === undefined)
                        continue;
                    // Explicit replacements can pass through absence, a new tree, and restoration.
                    let expected = restoredParentIds.get(original);
                    if (expected === undefined) {
                        const replacement = replacedById.get(original);
                        const written = replacement === undefined ? undefined : writes?.get(replacement);
                        if (written === undefined)
                            expected = original;
                        else if (written?.kind === 'directory')
                            expected = entryId(written.stat);
                    }
                    if (expected === undefined)
                        unchanged = false;
                    else if (expected !== prunedId && !matchesParent(dir, original, expected)) {
                        recordConflict(toPosix(path.relative(root, dir)) || '.', dir);
                        unchanged = false;
                    }
                }
                return unchanged;
            };
            if (pendingParents) {
                // A staged parent is expected to be missing until its entry is returned.
                const staged = new Set(pendingParents.moves.map(({ original }) => entryId(original)));
                for (const [dir, before] of pendingParents.dirs) {
                    const id = entryId(before);
                    if (!staged.has(id))
                        matchesParent(dir, id);
                }
            }
            const createdDirs = [...this.createdDirs].sort((a, b) => b.length - a.length);
            const checkCreatedDirectory = (dir, expected) => {
                const rel = toPosix(path.relative(root, dir));
                try {
                    checkRollbackPath?.(rel);
                    const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
                    if (sameDirectory(current, expected.stat) && current.mode === expected.stat.mode)
                        return true;
                }
                catch {
                    // An inaccessible directory cannot be verified.
                }
                recordConflict(rel, dir);
                return false;
            };
            const blockedPath = (abs) => {
                if (conflictingOutputs.has(abs))
                    return true;
                for (const dir of parentsOf(abs))
                    if (conflictingOutputs.has(dir))
                        return true;
                return false;
            };
            // Check the whole created tree before treating any descendant file as ours.
            if (writes)
                for (const dir of [...createdDirs].reverse()) {
                    const expected = writes.get(dir);
                    if (expected?.kind === 'directory' && !blockedPath(dir))
                        checkCreatedDirectory(dir, expected);
                }
            const mayRestore = ({ rel, abs, bytes, mode, id }) => {
                if (!writes)
                    return true;
                const written = writes.get(abs);
                if (written === undefined || written?.kind === 'directory' || blockedPath(abs))
                    return false;
                try {
                    if (!unchangedParents(abs)) {
                        if (!blockedPath(abs))
                            recordConflict(rel, abs);
                        return false;
                    }
                    checkRollbackPath?.(rel);
                    if (bytes !== null && matchesImage(abs, { bytes, mode, id: written === null ? id : written.id }))
                        return false;
                    if (matchesImage(abs, written))
                        return true;
                }
                catch {
                    // An unreadable destination is not evidence that this operation still owns it.
                }
                recordConflict(rel, abs);
                return false;
            };
            for (const entry of saved) {
                const { abs, bytes } = entry;
                if (bytes !== null || (writes && writes.get(abs)?.kind !== 'file'))
                    continue;
                if (mayRestore(entry) && existsSync(abs) && !lstatSync(abs).isDirectory())
                    this.removeOutput(abs);
            }
            for (const dir of createdDirs) {
                const relative = toPosix(path.relative(root, dir));
                const expected = writes?.get(dir);
                try {
                    if (writes) {
                        if (expected?.kind !== 'directory' || blockedPath(dir) || !checkCreatedDirectory(dir, expected))
                            continue;
                        if (!unchangedParents(dir)) {
                            recordConflict(relative, dir);
                            continue;
                        }
                    }
                    rmdirSync(dir);
                    if (expected?.kind === 'directory')
                        for (const file of expected.paths)
                            writes?.set(file, null);
                }
                catch (e) {
                    const code = e.code;
                    if (writes)
                        recordConflict(relative, dir);
                    else if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST')
                        throw e;
                }
            }
            const blockedStage = [];
            if (pendingParents?.stage) {
                const stage = pendingParents.stage;
                for (const move of [...pendingParents.moves].reverse()) {
                    const { dir, destination, backup, original, entry } = move;
                    const rel = toPosix(path.relative(this.root, dir));
                    try {
                        const parentsUnchanged = unchangedParents(dir);
                        pendingParents.checkPath(rel);
                        if (parentsUnchanged && sameDirectory(lstatSync(stage.path, { bigint: true }), stage)) {
                            const staged = lstatSync(backup, { bigint: true });
                            if (staged.dev === entry.dev && staged.ino === entry.ino && staged.mode === entry.mode
                                && !lstatSync(destination, { throwIfNoEntry: false })) {
                                renameSync(backup, destination);
                                continue;
                            }
                        }
                    }
                    catch {
                        // Leave the staged entry in place if its destination changed.
                    }
                    recordConflict(rel, dir);
                    blockedStage.push(move);
                    blockedParents.add(entryId(original));
                }
            }
            const mayRestoreDir = (abs) => !conflictingOutputs.has(abs) && unchangedParents(abs);
            const restoredDirs = [];
            for (const dir of dirs) {
                const { rel, abs, mode, id } = dir;
                if (!mayRestoreDir(abs) || (writes && writes.get(abs) === undefined))
                    continue;
                if (writes) {
                    // A previously removed path must remain absent or have been cleared by rollback.
                    let absent = false;
                    try {
                        checkRollbackPath?.(rel);
                        absent = writes.get(abs) === null && matchesImage(abs, null) === true;
                    }
                    catch {
                        // An inaccessible destination cannot be confirmed absent.
                    }
                    if (!absent) {
                        recordConflict(rel, abs);
                        continue;
                    }
                }
                const created = mkdirSync(abs, { recursive: true, mode: 0o700 });
                if (writes && !created) {
                    recordConflict(rel, abs);
                    continue;
                }
                // The umask can remove owner permissions needed to restore descendants.
                if (created && mode !== null)
                    chmodSync(abs, 0o700);
                if (prunePathCheck && id !== undefined)
                    restoredParentIds.set(id, entryId(lstatSync(abs, { bigint: true })));
                restoredDirs.push(dir);
            }
            for (const entry of saved) {
                const { rel, abs, bytes, mode } = entry;
                if (bytes === null || !mayRestore(entry))
                    continue;
                const secure = atomic?.paths.has(rel) ? atomic : undefined;
                const restoredMode = secure && !secure.restoreOriginalMode ? 0o600 : mode;
                const written = writes?.get(abs);
                const sameBytes = writes ? written?.kind === 'file' && written.bytes.equals(bytes)
                    : existsSync(abs) && readFileSync(abs).equals(bytes);
                if (!sameBytes) {
                    mkdirSync(path.dirname(abs), { recursive: true });
                    this.#configuration.atomicWrite(abs, bytes, { mode: restoredMode, stagingDir: secure?.stagingDir });
                }
                else if (mode !== null && restoredMode !== null) {
                    const now = lstatSync(abs);
                    if (now.isFile() && (now.mode & 0o7777) !== mode)
                        chmodSync(abs, restoredMode);
                }
            }
            for (const { abs, mode } of restoredDirs.reverse())
                if (mode !== null && mayRestoreDir(abs))
                    chmodSync(abs, mode);
            if (conflicts.size) {
                const staged = blockedStage.map(({ dir, backup }) => `${toPosix(path.relative(this.root, dir))} (${backup})`);
                const stage = staged.length ? `. Staged paths: ${staged.join(', ')}` : '';
                throw new Error(`${error instanceof Error ? error.message : String(error)}. Manual recovery required for layout outputs changed during rollback: ${[...conflicts].join(', ')}${stage}`, { cause: error });
            }
            throw error;
        }
        finally {
            this.deferred = false;
            this.createdDirs.clear();
            this.#ownershipWrites = undefined;
            this.#pendingParents = undefined;
            for (const fd of this.#ownershipReadFds)
                closeSync(fd);
            this.#ownershipReadFds.clear();
            if (!applied)
                cleanParentStage(pendingParents, false);
        }
        try {
            this.sources?.finalize();
            this.layout?.finalize();
            return result;
        }
        finally {
            cleanParentStage(pendingParents, true);
        }
    }
    preflight(reject = this.#configuration.reject) {
        for (const rel of [...this.replacedFiles, ...this.replacedDirs])
            if (!isInnerRelPath(rel) || path.resolve(this.root, rel) === this.root)
                throw new Error('Replacement escapes the root');
        if (this.#configuration.protectEdits) {
            for (const [rel, hash] of Object.entries(this.old.files)) {
                if (this.stagedRel.has(rel) || this.released.has(rel) || this.#group(rel) || !isInnerRelPath(rel))
                    continue;
                const file = path.join(this.root, rel);
                if (existsSync(file) && sha256(readFileSync(file)) !== hash) {
                    this.conflicts.push(this.#configuration.text.edited(rel, 'prune'));
                }
            }
        }
        if (this.outside.length) {
            reject(this.#configuration.text.outside(this.outside));
        }
        if (this.collisions.length) {
            reject(this.#configuration.text.collision(this.collisions));
        }
        if (this.conflicts.length) {
            reject(this.#configuration.text.conflict(this.conflicts));
        }
    }
    commit(beforeWrites, atomic, mutations) {
        this.preflight(mutations ? message => { throw new Error(message); } : undefined);
        if (mutations)
            for (const staged of this.staged) {
                if (this.#group(staged.rel) || this.replacedDirs.has(staged.rel))
                    continue;
                const current = existsSync(staged.abs) ? sha256(readFileSync(staged.abs)) : null;
                if (current !== staged.diskHash)
                    throw new Error(`Staged output changed: ${staged.rel}`);
            }
        beforeWrites?.();
        if (this.#configuration.artifacts) {
            this.layout = this.#configuration.artifacts.commit(this.root, this.staged, this.old, mutations);
            this.links = this.layout.links;
        }
        try {
            for (const rel of this.replacedFiles) {
                const file = path.join(this.root, rel);
                if (mutations)
                    mutations.remove(file);
                else
                    this.removeOutput(file);
            }
            for (const rel of [...this.replacedDirs].sort((a, b) => b.length - a.length)) {
                const file = path.join(this.root, rel);
                if (mutations) {
                    if (readdirSync(file).length)
                        throw new Error(`Expected an empty replacement directory: ${rel}`);
                    mutations.remove(file);
                }
                else {
                    rmdirSync(file);
                    this.#ownershipWrites?.set(file, null);
                }
            }
            for (const s of this.staged) {
                if (this.#group(s.rel)) {
                    this.files[s.rel] = s.newHash;
                    if (s.mode)
                        this.execFiles.add(s.rel);
                    if (s.diskHash !== s.newHash)
                        (s.diskHash === null ? this.written : this.updated).push(s.rel);
                    continue;
                }
                if (s.diskHash === s.newHash) {
                    this.files[s.rel] = s.newHash;
                    if (this.#applyMode(s, mutations))
                        this.updated.push(s.rel);
                    continue;
                }
                if (s.oldHash && s.diskHash !== null && s.diskHash !== s.oldHash)
                    this.overwrittenEdits.push(s.rel);
                if (mutations) {
                    const previous = lstatSync(s.abs, { throwIfNoEntry: false });
                    const current = atomic?.paths.has(s.rel) ? 0o600 : (previous?.mode ?? (0o666 & ~process.umask())) & 0o7777;
                    mutations.write(s.abs, s.buf, this.#desiredMode(s, current));
                }
                else {
                    const parent = path.dirname(s.abs);
                    const firstCreated = mkdirSync(parent, { recursive: true });
                    if (this.deferred && firstCreated) {
                        const first = path.resolve(firstCreated);
                        for (let dir = path.resolve(parent); dir === first || dir.startsWith(first + path.sep); dir = path.dirname(dir)) {
                            const created = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
                            if (created?.isDirectory()) {
                                this.createdDirs.add(dir);
                                this.#ownershipWrites?.set(dir, { kind: 'directory', stat: created, paths: [dir] });
                            }
                            if (dir === first)
                                break;
                        }
                    }
                    if (this.#ownershipWrites) {
                        const current = atomic?.paths.has(s.rel) ? 0o600
                            : (lstatSync(s.abs, { throwIfNoEntry: false })?.mode ?? (0o666 & ~process.umask())) & 0o7777;
                        const mode = process.platform === 'win32' ? null : this.#desiredMode(s, current);
                        const written = { kind: 'file', bytes: s.buf, mode };
                        const retainRead = mode !== null && !(mode & 0o400) ? (fd) => {
                            this.#ownershipReadFds.add(fd);
                            written.fd = fd;
                        } : undefined;
                        this.#configuration.atomicWrite(s.abs, s.buf, { mode, stagingDir: atomic?.stagingDir, ...(retainRead && { retainRead }) });
                        this.#ownershipWrites.set(s.abs, written);
                        if (mode !== null) {
                            const stat = written.fd === undefined ? lstatSync(s.abs, { bigint: true }) : fstatSync(written.fd, { bigint: true });
                            written.id = entryId(stat);
                        }
                    }
                    else {
                        if (atomic?.paths.has(s.rel))
                            this.#configuration.atomicWrite(s.abs, s.buf, { mode: 0o600, stagingDir: atomic.stagingDir });
                        else
                            writeFileSync(s.abs, s.buf);
                        this.#applyMode(s);
                    }
                }
                (s.diskHash === null ? this.written : this.updated).push(s.rel);
                this.files[s.rel] = s.newHash;
            }
            if (!mutations) {
                this.#recordCreatedAliases();
                this.sources = this.commitBindings?.();
            }
        }
        catch (error) {
            if (!this.deferred && !mutations)
                this.layout?.rollback();
            throw error;
        }
        if (!this.deferred && !mutations)
            this.layout?.finalize();
    }
    apply(beforeWrites, atomic, mutations) {
        this.commit(beforeWrites, atomic, mutations);
        return this.prune(mutations);
    }
    #recordCreatedAliases() {
        const writes = this.#ownershipWrites;
        if (!writes || !this.createdDirs.size)
            return;
        const byId = new Map();
        for (const dir of this.createdDirs) {
            const entry = writes.get(dir);
            if (entry?.kind === 'directory')
                byId.set(entryId(entry.stat), entry);
        }
        for (const [file, expected] of writes) {
            if (expected)
                continue;
            try {
                const observed = lstatSync(file, { bigint: true, throwIfNoEntry: false });
                const created = observed?.isDirectory() && byId.get(entryId(observed));
                if (!created)
                    continue;
                created.paths.push(file);
                writes.set(file, created);
            }
            catch {
                // Only a lookup that resolves to the same directory belongs to this entry.
            }
        }
    }
    #desiredMode(s, current) {
        if (s.mode === null || process.platform === 'win32')
            return current;
        const execute = s.mode & EXEC_BITS;
        if (execute)
            this.execFiles.add(s.rel);
        return (current & ~EXEC_BITS) | execute;
    }
    #applyMode(s, mutations) {
        if (s.mode === null || process.platform === 'win32')
            return false;
        const stat = statSync(s.abs, { bigint: true });
        const current = Number(stat.mode & 4095n);
        const desired = this.#desiredMode(s, current);
        if (desired === current)
            return false;
        if (mutations)
            mutations.write(s.abs, s.buf, desired);
        else {
            chmodSync(s.abs, desired);
            this.#ownershipWrites?.set(s.abs, { kind: 'file', bytes: s.buf, mode: desired, id: entryId(stat) });
        }
        return true;
    }
    prune(mutations) {
        const removed = [];
        for (const rel of this.released)
            delete this.files[rel];
        // A case-only rename may identify the same file on a case-insensitive filesystem.
        const own = new Set(Object.keys(this.files).map((s) => s.toLowerCase()));
        for (const rel of Object.keys(this.old.files)) {
            if (this.replacedFiles.has(rel) || this.released.has(rel))
                continue;
            if (this.#group(rel))
                continue;
            if (this.files[rel])
                continue;
            if (!isInnerRelPath(rel))
                continue;
            const abs = path.join(this.root, rel);
            if (existsSync(abs)) {
                if (own.has(rel.toLowerCase())) {
                    const old = lstatSync(abs, { bigint: true });
                    const aliasesNew = Object.keys(this.files).some(next => {
                        if (next.toLowerCase() !== rel.toLowerCase())
                            return false;
                        const file = lstatSync(path.join(this.root, next), { bigint: true, throwIfNoEntry: false });
                        return file && file.dev === old.dev && file.ino === old.ino;
                    });
                    if (aliasesNew)
                        continue;
                }
                if (mutations)
                    mutations.remove(abs);
                else
                    this.removeOutput(abs);
                removed.push(rel);
                if (!mutations)
                    this.#rmEmptyParents(path.dirname(abs));
            }
        }
        if (this.#pendingParents)
            this.#stageEmptyParents(this.#pendingParents);
        return removed;
    }
    #stageEmptyParents(prune) {
        // Moving empty children first makes their empty parents eligible in the same pass.
        for (const [dir, before] of [...prune.dirs].sort(([a], [b]) => b.length - a.length)) {
            const rel = toPosix(path.relative(this.root, dir));
            let destination = dir;
            try {
                prune.checkPath(rel);
                const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
                if (!sameDirectory(current, before) || current.mode !== before.mode || readdirSync(dir).length)
                    continue;
                // Use the spelling stored on disk when an ownership path uses a case alias.
                const parent = path.dirname(dir), basename = path.basename(dir);
                try {
                    const names = readdirSync(parent);
                    const name = names.includes(basename) ? basename : names.find(name => sameDirectory(lstatSync(path.join(parent, name), { bigint: true, throwIfNoEntry: false }), before));
                    if (name === undefined)
                        continue;
                    destination = path.join(parent, name);
                }
                catch (error) {
                    const code = error.code;
                    // A searchable parent may deny listing while still allowing access by name.
                    if (code !== 'EACCES' && code !== 'EPERM')
                        throw error;
                }
            }
            catch {
                continue;
            }
            if (!prune.stage) {
                try {
                    const stagingPath = mkdtempSync(path.join(path.resolve(prune.base), '.layout-prune-'));
                    const stat = lstatSync(stagingPath, { bigint: true });
                    prune.stage = { path: stagingPath, dev: stat.dev, ino: stat.ino, mode: stat.mode };
                    if (!stat.isDirectory() || (stat.mode & 63n) !== 0n)
                        break;
                }
                catch {
                    break;
                }
            }
            const stage = prune.stage, backup = path.join(stage.path, String(prune.moves.length));
            try {
                if (stage.dev !== before.dev || !sameDirectory(lstatSync(stage.path, { bigint: true }), stage))
                    continue;
                const current = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
                if (!sameDirectory(current, before) || current.mode !== before.mode || readdirSync(destination).length)
                    continue;
                renameSync(destination, backup);
            }
            catch {
                // A failed move, including EXDEV, leaves the directory in place.
                continue;
            }
            const move = { dir, destination, backup, original: before, entry: before, verified: false };
            prune.moves.push(move);
            const current = lstatSync(backup, { bigint: true });
            move.entry = current;
            move.verified = sameDirectory(current, before) && current.mode === before.mode && readdirSync(backup).length === 0;
            if (!move.verified) {
                throw new Error(`Layout directory changed during pruning: ${rel}`);
            }
        }
    }
    #rmEmptyParents(dir) {
        while (dir !== this.root && dir.startsWith(this.root)) {
            try {
                if (this.#pendingParents) {
                    if (this.#pendingParents.dirs.has(dir))
                        break;
                    const current = lstatSync(dir, { bigint: true });
                    if (!current.isDirectory())
                        break;
                    this.#pendingParents.dirs.set(dir, current);
                }
                else {
                    if (readdirSync(dir).length > 0)
                        break;
                    rmdirSync(dir);
                }
            }
            catch {
                break;
            }
            dir = path.dirname(dir);
        }
    }
}
export function createOutputWriter(root, ownership, options) {
    if (!path.isAbsolute(root))
        throw new TypeError('Expected an absolute output root');
    return new Writer(root, ownership, options);
}
