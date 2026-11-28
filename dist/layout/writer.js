import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, rmdirSync, readdirSync, statSync, lstatSync, chmodSync, } from 'node:fs';
import path from 'node:path';
import { sha256, toPosix, writeAtomic, isInnerRelPath } from './fs.js';
function matchesImage(file, image) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!image)
        return !stat;
    return stat?.isFile() && stat.nlink === 1 && (image.mode === null || (stat.mode & 0o7777) === image.mode)
        && readFileSync(file).equals(image.bytes);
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
    createdDirs = new Map();
    #ownershipWrites;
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
        const dirs = [...this.replacedDirs].map(rel => {
            const abs = path.join(this.root, rel);
            return { abs, mode: process.platform === 'win32' ? null : lstatSync(abs).mode & 0o7777 };
        });
        const paths = new Set([...this.staged.map((s) => s.rel), ...Object.keys(this.old.files).filter(rel => !this.released.has(rel)), ...extraPaths]);
        const saved = [...paths].filter((rel) => !this.#group(rel) && isInnerRelPath(rel)).map((rel) => {
            const abs = path.join(this.root, rel);
            const stat = existsSync(abs) ? lstatSync(abs) : undefined;
            const mode = process.platform !== 'win32' && stat?.isFile() ? stat.mode & 0o7777 : null;
            return { rel, abs, bytes: stat && !this.replacedDirs.has(rel) ? readFileSync(abs) : null, mode };
        });
        this.commitBindings = commitBindings;
        this.deferred = true;
        const writes = checkRollbackPath ? (this.#ownershipWrites = new Map()) : undefined;
        let result;
        try {
            result = await apply();
        }
        catch (error) {
            this.sources?.rollback();
            this.layout?.rollback();
            const conflicts = [];
            const mayRestore = ({ rel, abs, bytes, mode }) => {
                if (!writes)
                    return true;
                if (!writes.has(abs))
                    return false;
                try {
                    checkRollbackPath?.(rel);
                    if (matchesImage(abs, bytes === null ? null : { bytes, mode }))
                        return false;
                    if (matchesImage(abs, writes.get(abs)))
                        return true;
                }
                catch {
                    // An unreadable destination is not evidence that this operation still owns it.
                }
                conflicts.push(rel);
                return false;
            };
            for (const entry of saved) {
                const { abs, bytes } = entry;
                if (bytes === null && mayRestore(entry) && existsSync(abs) && !lstatSync(abs).isDirectory())
                    rmSync(abs);
            }
            for (const [dir, created] of [...this.createdDirs].sort(([a], [b]) => b.length - a.length)) {
                const relative = toPosix(path.relative(this.root, dir));
                try {
                    if (checkRollbackPath) {
                        checkRollbackPath(relative);
                        const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
                        if (!current)
                            continue;
                        if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino) {
                            conflicts.push(relative);
                            continue;
                        }
                    }
                    rmdirSync(dir);
                }
                catch (e) {
                    const code = e.code;
                    if (code === 'ENOENT')
                        continue;
                    if (checkRollbackPath)
                        conflicts.push(relative);
                    else if (code !== 'ENOTEMPTY' && code !== 'EEXIST')
                        throw e;
                }
            }
            for (const { abs } of dirs)
                mkdirSync(abs, { recursive: true, mode: 0o700 });
            for (const entry of saved) {
                const { rel, abs, bytes, mode } = entry;
                if (bytes === null || !mayRestore(entry))
                    continue;
                const secure = atomic?.paths.has(rel) ? atomic : undefined;
                const restoredMode = secure && !secure.restoreOriginalMode ? 0o600 : mode;
                if (!existsSync(abs) || !readFileSync(abs).equals(bytes)) {
                    mkdirSync(path.dirname(abs), { recursive: true });
                    this.#configuration.atomicWrite(abs, bytes, { mode: restoredMode, stagingDir: secure?.stagingDir });
                }
                else if (mode !== null && restoredMode !== null) {
                    const now = lstatSync(abs);
                    if (now.isFile() && (now.mode & 0o7777) !== mode)
                        chmodSync(abs, restoredMode);
                }
            }
            for (const { abs, mode } of dirs.reverse())
                if (mode !== null)
                    chmodSync(abs, mode);
            if (conflicts.length) {
                throw new Error(`${error instanceof Error ? error.message : String(error)}. Manual recovery required for layout outputs changed during rollback: ${conflicts.join(', ')}`, { cause: error });
            }
            throw error;
        }
        finally {
            this.deferred = false;
            this.createdDirs.clear();
            this.#ownershipWrites = undefined;
        }
        this.sources?.finalize();
        this.layout?.finalize();
        return result;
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
                else
                    rmdirSync(file);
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
                            if (created?.isDirectory())
                                this.createdDirs.set(dir, created);
                            if (dir === first)
                                break;
                        }
                    }
                    if (this.#ownershipWrites) {
                        const current = atomic?.paths.has(s.rel) ? 0o600
                            : (lstatSync(s.abs, { throwIfNoEntry: false })?.mode ?? (0o666 & ~process.umask())) & 0o7777;
                        const mode = process.platform === 'win32' ? null : this.#desiredMode(s, current);
                        this.#configuration.atomicWrite(s.abs, s.buf, { mode, stagingDir: atomic?.stagingDir });
                        this.#ownershipWrites.set(s.abs, { bytes: s.buf, mode });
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
            if (!mutations)
                this.sources = this.commitBindings?.();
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
        const current = statSync(s.abs).mode & 0o7777;
        const desired = this.#desiredMode(s, current);
        if (desired === current)
            return false;
        if (mutations)
            mutations.write(s.abs, s.buf, desired);
        else {
            chmodSync(s.abs, desired);
            this.#ownershipWrites?.set(s.abs, { bytes: s.buf, mode: desired });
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
        return removed;
    }
    #rmEmptyParents(dir) {
        while (dir !== this.root && dir.startsWith(this.root)) {
            try {
                if (readdirSync(dir).length > 0)
                    break;
                rmdirSync(dir);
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
