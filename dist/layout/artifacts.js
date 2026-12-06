import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync, } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sha256, toPosix, isInside, isInnerRelPath, switchDirectoryBinding } from './fs.js';
import { artifactDirectoryAccess } from './artifact-directory.js';
const conflict = (code) => ({ status: 'conflict', code });
const errno = (error) => error.code;
const stats = { bigint: true, throwIfNoEntry: false };
const entryId = (stat) => `${stat.dev}:${stat.ino}`;
const preimage = (stat) => `${entryId(stat)}:${stat.mode}:${stat.size}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}`;
const sameEntry = (actual, before) => !!actual && typeof actual !== 'string' && preimage(actual) === preimage(before);
const execBits = 0o111;
function filesIn(dir, prefix = '') {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory())
            return filesIn(path.join(dir, entry.name), rel);
        return [rel];
    });
}
function validateOld(root, group, old, store) {
    const dir = path.join(root, group);
    let stat;
    try {
        stat = lstatSync(dir);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
    if (stat.isSymbolicLink()) {
        if (!existsSync(dir))
            store.reject('broken-link', group);
        const target = realpathSync(dir);
        if (path.relative(path.dirname(target), store.trustedArtifacts.path) === '' && /^[a-f0-9]{64}$/.test(path.basename(target))) {
            return validatePublishedBinding(target, group, old, store);
        }
        if (!isInside(store.root, dir))
            store.reject('outside-store', group);
    }
    else if (!stat.isDirectory())
        store.reject('not-directory', group);
    const files = filesIn(dir).flatMap((rel) => {
        const file = path.join(dir, rel);
        if (!store.nestedLinks?.has(`${group}/${rel}`) || !lstatSync(file).isSymbolicLink())
            return [rel];
        if (!existsSync(file) || !isInside(store.root, file))
            store.reject('outside-store', `${group}/${rel}`);
        return filesIn(file, rel);
    });
    const changed = files.filter((rel) => {
        const file = path.join(dir, rel);
        return !lstatSync(file).isFile() || old.files[`${group}/${rel}`] !== sha256(readFileSync(file));
    });
    if (changed.length)
        store.reject('foreign-files', group, changed);
    return true;
}
function planArtifact(group, entries, select, store) {
    const selected = entries.filter(entry => {
        if (typeof entry?.rel !== 'string')
            throw new TypeError(`Invalid staged artifact: ${group}`);
        return select(entry.rel) === group;
    }).sort((a, b) => a.rel.localeCompare(b.rel));
    if (!selected.length)
        return null;
    const files = new Set();
    const parents = new Set();
    const rows = selected.map(({ rel, newHash, mode, buf }) => {
        const relative = rel.slice(group.length + 1);
        const name = path.posix.normalize('/' + toPosix(relative)).slice(1);
        if (!isInnerRelPath(rel) || /\0/.test(relative) || !name || name.endsWith('/')
            || (process.platform === 'win32' && relative.includes(':')) || files.has(name)
            || (mode != null && (!Number.isSafeInteger(mode) || mode < 0))
            || (typeof buf !== 'string' && !Buffer.isBuffer(buf)) || sha256(buf) !== newHash)
            throw new TypeError(`Invalid staged artifact: ${group}`);
        files.add(name);
        for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent))
            parents.add(parent);
        return [name, newHash, mode ?? 0];
    });
    if (rows.some(([name]) => parents.has(name)))
        throw new TypeError(`Invalid staged artifact: ${group}`);
    // The digest keeps the original relative spelling and stable localeCompare order from v0.3.0.
    const digest = sha256(JSON.stringify([store.renderer, selected.map(({ rel, newHash, mode }) => [
            rel.slice(group.length + 1), newHash, mode ?? 0,
        ])]));
    return { identity: Object.freeze({ digest, target: path.join(store.artifacts, digest) }), entries: selected, rows, parents };
}
function storePath(store) {
    return { location: path.resolve(store.artifacts), trusted: store.trustedArtifacts };
}
function locateStore({ location, trusted }) {
    try {
        const physical = realpathSync(location);
        if (path.relative(physical, trusted.path) !== '')
            return conflict('outside-store');
        const directory = lstatSync(trusted.path, stats);
        const id = `${trusted.dev}:${trusted.ino}`;
        if (!directory?.isDirectory() || entryId(directory) !== id)
            return conflict('outside-store');
        return { location: trusted.path, id };
    }
    catch (error) {
        if (errno(error) === 'ELOOP')
            return conflict('broken-link');
        if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR')
            return conflict('outside-store');
        return conflict('unreadable');
    }
}
function inside(directory, file) {
    const relative = path.relative(directory, file);
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}
function linkTarget(file) {
    try {
        return realpathSync(file);
    }
    catch (error) {
        if (['ELOOP', 'ENOENT', 'ENOTDIR'].includes(errno(error) ?? ''))
            return conflict('broken-link');
        throw error;
    }
}
function linkConflict(target, parent, scope) {
    const resolved = linkTarget(path.resolve(parent, target));
    if (typeof resolved !== 'string')
        return resolved.code;
    return inside(scope.location, resolved) ? 'modified-artifact' : 'outside-store';
}
function withDirectory(access, parent, name, before, run) {
    const fd = access.openDirectory(parent, name);
    try {
        if (preimage(fstatSync(fd, { bigint: true })) !== preimage(before))
            throw new Error('Artifact directory changed while opening');
        return run(fd);
    }
    finally {
        closeSync(fd);
    }
}
function matchesHash(access, parent, name, before, hash) {
    if (!before.isFile() || before.nlink !== 1n)
        return false;
    const fd = access.openFile(parent, name);
    try {
        return preimage(fstatSync(fd, { bigint: true })) === preimage(before)
            && sha256(readFileSync(fd)) === hash
            && preimage(fstatSync(fd, { bigint: true })) === preimage(before)
            && sameEntry(access.entry(parent, name), before);
    }
    finally {
        closeSync(fd);
    }
}
function matchesFileByPath(file, before, hash, modeSpec) {
    if (!before.isFile() || before.nlink !== 1n)
        return false;
    if (path.relative(file, realpathSync(file)) !== '')
        return false;
    if (modeSpec && process.platform !== 'win32') {
        const [rel, mode] = modeSpec;
        // Publication seals execute bits except under .git, which retains its staged mode.
        const expected = rel.split('/').includes('.git') ? mode & execBits : (mode & execBits) ? execBits : 0;
        if ((Number(before.mode) & execBits) !== expected)
            return false;
    }
    const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(file, flags);
    try {
        const after = lstatSync(file, stats);
        return preimage(fstatSync(fd, { bigint: true })) === preimage(before)
            && sha256(readFileSync(fd)) === hash
            && preimage(fstatSync(fd, { bigint: true })) === preimage(before)
            && !!after
            && preimage(after) === preimage(before);
    }
    finally {
        closeSync(fd);
    }
}
function inspectContentsByPath(plan, physical, entry, scope) {
    if (entry.isSymbolicLink())
        return conflict(linkConflict(entry.isSymbolicLink() ? physical : physical, path.dirname(physical), scope));
    if (!entry.isDirectory())
        return conflict('not-directory');
    const pending = new Map(plan.rows.map(row => [row[0], row]));
    const preimages = new Map();
    const visit = (dir, parent, before) => {
        if (path.relative(dir, realpathSync(dir)) !== '')
            return 'outside-store';
        preimages.set(parent, preimage(before));
        for (const name of readdirSync(dir).sort()) {
            const rel = parent ? `${parent}/${name}` : name;
            const file = path.join(dir, name);
            const current = lstatSync(file, stats);
            if (!current)
                return 'unverifiable-identity';
            const row = pending.get(rel);
            if (!row && !plan.parents.has(rel))
                return 'foreign-artifact-files';
            if (current.isSymbolicLink())
                return linkConflict(file, dir, scope);
            if (row) {
                if (!matchesFileByPath(file, current, row[1], [rel, row[2]]))
                    return 'modified-artifact';
                preimages.set(rel, preimage(current));
                pending.delete(rel);
            }
            else {
                if (!current.isDirectory())
                    return 'modified-artifact';
                const issue = visit(file, rel, current);
                if (issue)
                    return issue;
            }
        }
        const after = lstatSync(dir, stats);
        if (!after || preimage(after) !== preimage(before))
            return 'unverifiable-identity';
    };
    const issue = visit(physical, '', entry);
    if (issue)
        return conflict(issue);
    const missing = [...pending.keys()];
    return { status: missing.length ? 'incomplete' : 'verified', scope, preimages, missing };
}
function inspectContents(plan, access, storeFd, snapshotName, entry, scope) {
    if (typeof entry === 'string')
        return conflict(linkConflict(entry, scope.location, scope));
    if (!entry.isDirectory())
        return conflict('not-directory');
    const pending = new Map(plan.rows.map(row => [row[0], row]));
    const preimages = new Map();
    const visit = (dir, parent, before) => {
        preimages.set(parent, preimage(before));
        for (const name of access.names(dir)) {
            const rel = parent ? `${parent}/${name}` : name;
            const row = pending.get(rel);
            if (!row && !plan.parents.has(rel))
                return 'foreign-artifact-files';
            const current = access.entry(dir, name);
            if (!current)
                return 'unverifiable-identity';
            if (typeof current === 'string')
                return linkConflict(current, path.join(scope.location, snapshotName, parent), scope);
            if (row) {
                const [rel, hash, mode] = row;
                if (process.platform !== 'win32') {
                    // Publication seals execute bits except under .git, which retains its staged mode.
                    const expected = rel.split('/').includes('.git') ? mode & execBits : (mode & execBits) ? execBits : 0;
                    if ((Number(current.mode) & execBits) !== expected)
                        return 'modified-artifact';
                }
                if (!matchesHash(access, dir, name, current, hash))
                    return 'modified-artifact';
                preimages.set(rel, preimage(current));
                pending.delete(rel);
            }
            else {
                if (!current.isDirectory())
                    return 'modified-artifact';
                const issue = withDirectory(access, dir, name, current, child => visit(child, rel, current));
                if (issue)
                    return issue;
                if (!sameEntry(access.entry(dir, name), current))
                    return 'unverifiable-identity';
            }
        }
        if (preimage(fstatSync(dir, { bigint: true })) !== preimage(before))
            return 'unverifiable-identity';
    };
    const issue = withDirectory(access, storeFd, snapshotName, entry, snapshot => visit(snapshot, '', entry));
    if (issue)
        return conflict(issue);
    if (!sameEntry(access.entry(storeFd, snapshotName), entry))
        return conflict('unverifiable-identity');
    const missing = [...pending.keys()];
    return { status: missing.length ? 'incomplete' : 'verified', scope, preimages, missing };
}
function openStore(scope, paths) {
    const fd = openSync(scope.location, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        if (entryId(fstatSync(fd, { bigint: true })) === scope.id && isDeepStrictEqual(locateStore(paths), scope))
            return fd;
        throw new Error('Artifact store changed while opening');
    }
    catch (error) {
        closeSync(fd);
        throw error;
    }
}
function inspectSnapshot(plan, access, fd, scope) {
    const entry = access.entry(fd, plan.identity.digest);
    return entry ? inspectContents(plan, access, fd, plan.identity.digest, entry, scope) : { status: 'missing', scope };
}
function inspect(plan, target, store) {
    try {
        const scope = locateStore(store);
        if ('status' in scope)
            return scope;
        const physical = path.join(scope.location, plan.identity.digest);
        const expected = path.join(store.location, plan.identity.digest);
        if (target !== expected && target !== physical)
            return conflict(inside(store.location, target) || inside(scope.location, target) ? 'address-mismatch' : 'outside-store');
        const access = artifactDirectoryAccess();
        if (!access) {
            const entry = lstatSync(physical, stats);
            const result = entry ? inspectContentsByPath(plan, physical, entry, scope) : { status: 'missing', scope };
            return isDeepStrictEqual(locateStore(store), scope) ? result : conflict('outside-store');
        }
        try {
            const fd = openStore(scope, store);
            try {
                const result = inspectSnapshot(plan, access, fd, scope);
                return isDeepStrictEqual(locateStore(store), scope) ? result : conflict('outside-store');
            }
            finally {
                closeSync(fd);
            }
        }
        finally {
            access.close();
        }
    }
    catch (error) {
        if (errno(error) === 'ELOOP')
            return conflict('broken-link');
        if (errno(error) === 'ENOTDIR')
            return conflict('not-directory');
        return conflict('unreadable');
    }
}
function validatePublishedBinding(target, group, old, store) {
    const paths = storePath(store);
    const scope = locateStore(paths);
    if ('status' in scope)
        return rejectPublication(store, scope, group);
    const access = artifactDirectoryAccess();
    if (!access) {
        try {
            const entry = lstatSync(target, stats);
            if (!entry?.isDirectory() || path.relative(target, realpathSync(target)) !== '')
                return store.reject('modified-artifact', group);
            const changed = [];
            const visit = (dir, prefix, before) => {
                if (path.relative(dir, realpathSync(dir)) !== '')
                    store.reject('outside-store', group);
                for (const child of readdirSync(dir).sort()) {
                    const rel = prefix ? `${prefix}/${child}` : child;
                    const file = path.join(dir, child);
                    const stat = lstatSync(file, stats);
                    if (!stat)
                        return store.reject('modified-artifact', group);
                    if (stat.isDirectory())
                        visit(file, rel, stat);
                    else if (stat.isSymbolicLink() || !matchesFileByPath(file, stat, old.files[`${group}/${rel}`]))
                        changed.push(rel);
                }
                const after = lstatSync(dir, stats);
                if (!after || preimage(after) !== preimage(before))
                    store.reject('modified-artifact', group);
            };
            visit(target, '', entry);
            if (!isDeepStrictEqual(locateStore(paths), scope))
                return store.reject('outside-store', group);
            if (changed.length)
                store.reject('foreign-files', group, changed);
            return true;
        }
        catch (error) {
            const code = errno(error);
            if (code === 'ENOENT' || code === 'ENOTDIR')
                return store.reject('modified-artifact', group);
            throw error;
        }
    }
    try {
        const fd = openStore(scope, paths);
        try {
            const name = path.basename(target);
            const entry = access.entry(fd, name);
            if (!entry || typeof entry === 'string' || !entry.isDirectory())
                return store.reject('modified-artifact', group);
            const changed = [];
            const visit = (dir, prefix, before) => {
                for (const child of access.names(dir)) {
                    const rel = prefix ? `${prefix}/${child}` : child;
                    const entry = access.entry(dir, child);
                    if (entry && typeof entry !== 'string' && entry.isDirectory()) {
                        withDirectory(access, dir, child, entry, fd => visit(fd, rel, entry));
                        if (!sameEntry(access.entry(dir, child), entry))
                            store.reject('modified-artifact', group);
                    }
                    else if (!entry || typeof entry === 'string' || !matchesHash(access, dir, child, entry, old.files[`${group}/${rel}`])) {
                        changed.push(rel);
                    }
                }
                if (preimage(fstatSync(dir, { bigint: true })) !== preimage(before))
                    store.reject('modified-artifact', group);
            };
            withDirectory(access, fd, name, entry, dir => visit(dir, '', entry));
            if (!sameEntry(access.entry(fd, name), entry) || !isDeepStrictEqual(locateStore(paths), scope))
                return store.reject('modified-artifact', group);
            if (changed.length)
                store.reject('foreign-files', group, changed);
            return true;
        }
        finally {
            closeSync(fd);
        }
    }
    finally {
        access.close();
    }
}
function rejectPublication(store, result, target) {
    switch (result.code) {
        case 'broken-link':
        case 'outside-store':
        case 'not-directory':
        case 'foreign-artifact-files':
            return store.reject(result.code, target);
        default: return store.reject('modified-artifact', target);
    }
}
function checkPublication(plan, store, paths) {
    const result = inspect(plan, path.join(paths.location, plan.identity.digest), paths);
    const target = plan.identity.target;
    if (result.status === 'conflict')
        return rejectPublication(store, result, target);
    if (result.status === 'incomplete')
        return store.reject('modified-artifact', target);
    return result;
}
function writeStaged(access, dir, [name, ...tail], entry) {
    if (!tail.length) {
        const file = access.createFile(dir, name);
        try {
            writeFileSync(file, entry.buf);
            if (entry.mode)
                fchmodSync(file, fstatSync(file).mode | (entry.mode & 0o7777));
        }
        finally {
            closeSync(file);
        }
        return;
    }
    access.mkdir(dir, name, 0o777, true);
    const child = access.openDirectory(dir, name);
    try {
        writeStaged(access, child, tail, entry);
    }
    finally {
        closeSync(child);
    }
}
function sealStaged(access, fd, sealSelf = true) {
    for (const name of access.names(fd)) {
        if (name === '.git')
            continue;
        const entry = access.entry(fd, name);
        if (entry && typeof entry !== 'string' && entry.isDirectory()) {
            withDirectory(access, fd, name, entry, child => sealStaged(access, child, true));
        }
        else if (entry && typeof entry !== 'string' && entry.isFile() && entry.nlink === 1n) {
            const file = access.openFile(fd, name);
            try {
                if (preimage(fstatSync(file, { bigint: true })) !== preimage(entry))
                    throw new Error('Staged artifact file changed');
                fchmodSync(file, Number(entry.mode) & execBits ? 0o555 : 0o444);
            }
            finally {
                closeSync(file);
            }
        }
        else {
            throw new Error('Invalid staged artifact entry');
        }
    }
    if (sealSelf)
        fchmodSync(fd, 0o555);
}
function cleanStaging(access, fd) {
    fchmodSync(fd, 0o700);
    for (const name of access.names(fd)) {
        const entry = access.entry(fd, name);
        if (!entry)
            continue;
        if (typeof entry !== 'string' && entry.isDirectory()) {
            withDirectory(access, fd, name, entry, child => cleanStaging(access, child));
            const remaining = access.entry(fd, name);
            if (remaining && typeof remaining !== 'string' && entryId(remaining) === entryId(entry))
                access.remove(fd, name, true);
        }
        else {
            access.remove(fd, name, false);
        }
    }
}
function publishDirect(plan, store, paths, scope, unavailable, published) {
    if (process.permission)
        throw new Error(unavailable);
    const isLinux = process.platform === 'linux';
    const isPortable = process.platform === 'win32' || (process.platform === 'darwin' && process.arch !== 'arm64');
    if (!isLinux && !isPortable)
        throw new Error(unavailable);
    const ffi = isLinux ? process.getBuiltinModule('node:ffi') : undefined;
    if (isLinux && !ffi)
        throw new Error(unavailable);
    const native = ffi?.dlopen(null, {
        renameat2: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
    });
    const target = plan.identity.target;
    try {
        const check = () => {
            const result = checkPublication(plan, store, paths);
            if (result.status === 'incomplete')
                return store.reject('modified-artifact', target);
            return result;
        };
        const current = check();
        if (current.status === 'verified')
            return published(current);
        const storeFd = process.platform === 'win32' ? null : openStore(scope, paths);
        try {
            const stagingName = `.artifact-${randomUUID()}`;
            const stagingDir = path.join(scope.location, stagingName);
            mkdirSync(stagingDir, { mode: 0o700 });
            if (process.platform !== 'win32')
                chmodSync(stagingDir, 0o700);
            const privateDir = lstatSync(stagingDir, { bigint: true });
            if (privateDir.isSymbolicLink() || !privateDir.isDirectory() ||
                (process.platform !== 'win32' && (Number(privateDir.uid) !== process.geteuid?.() || (privateDir.mode & 511n) !== 448n))) {
                rmSync(stagingDir, { recursive: true, force: true });
                throw new Error(`${target}: artifact staging is not private`);
            }
            const stagingFd = process.platform === 'win32'
                ? null
                : openSync(stagingDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
                if (stagingFd !== null && entryId(fstatSync(stagingFd, { bigint: true })) !== entryId(privateDir))
                    throw new Error(`${target}: artifact staging is not private`);
                const snapshotDir = path.join(stagingDir, 'snapshot');
                mkdirSync(snapshotDir, { mode: 0o700 });
                for (const [index, [rel]] of plan.rows.entries()) {
                    const segments = rel.split('/');
                    let curDir = snapshotDir;
                    for (const segment of segments.slice(0, -1)) {
                        curDir = path.join(curDir, segment);
                        mkdirSync(curDir, { recursive: true });
                        const st = lstatSync(curDir, { throwIfNoEntry: false });
                        if (!st || st.isSymbolicLink() || !st.isDirectory())
                            throw new Error('Invalid staged artifact entry');
                    }
                    const entry = plan.entries[index];
                    const destFile = path.join(curDir, segments.at(-1));
                    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
                    const fileFd = openSync(destFile, flags, 0o600);
                    try {
                        writeFileSync(fileFd, entry.buf);
                        if (entry.mode && process.platform !== 'win32')
                            fchmodSync(fileFd, fstatSync(fileFd).mode | (entry.mode & 0o7777));
                    }
                    finally {
                        closeSync(fileFd);
                    }
                }
                if (process.platform !== 'win32') {
                    const sealTree = (dir, sealSelf) => {
                        for (const entryName of readdirSync(dir)) {
                            if (entryName === '.git')
                                continue;
                            const full = path.join(dir, entryName);
                            const st = lstatSync(full, { bigint: true });
                            if (st.isDirectory())
                                sealTree(full, true);
                            else if (st.isFile() && st.nlink === 1n)
                                chmodSync(full, Number(st.mode) & execBits ? 0o555 : 0o444);
                            else
                                throw new Error('Invalid staged artifact entry');
                        }
                        if (sealSelf)
                            chmodSync(dir, 0o555);
                    };
                    sealTree(snapshotDir, false);
                }
                const stagedStat = lstatSync(snapshotDir, { bigint: true });
                if (inspectContentsByPath(plan, snapshotDir, stagedStat, scope).status !== 'verified')
                    return store.reject('modified-artifact', target);
                const latest = check();
                if (latest.status === 'verified')
                    return published(latest);
                if (!sameEntry(lstatSync(snapshotDir, { bigint: true, throwIfNoEntry: false }), stagedStat))
                    return store.reject('modified-artifact', target);
                const destPath = path.join(scope.location, plan.identity.digest);
                let renamed = false;
                if (native && stagingFd !== null && storeFd !== null) {
                    renamed = native.functions.renameat2(stagingFd, Buffer.from('snapshot\0'), storeFd, Buffer.from(plan.identity.digest + '\0'), 1) === 0;
                }
                else if (!lstatSync(destPath, { throwIfNoEntry: false })) {
                    try {
                        renameSync(snapshotDir, destPath);
                        renamed = true;
                    }
                    catch {
                        renamed = false;
                    }
                }
                if (renamed && process.platform !== 'win32')
                    chmodSync(destPath, 0o555);
                const actual = check();
                if (!renamed && actual.status === 'missing')
                    throw new Error(`${target}: exclusive artifact rename failed`);
                if (actual.status !== 'verified')
                    return store.reject('modified-artifact', target);
                return published(actual);
            }
            finally {
                if (stagingFd !== null)
                    closeSync(stagingFd);
                if (process.platform !== 'win32') {
                    const unseal = (dir) => {
                        chmodSync(dir, 0o700);
                        for (const entryName of readdirSync(dir)) {
                            const full = path.join(dir, entryName);
                            const st = lstatSync(full, { throwIfNoEntry: false });
                            if (st?.isDirectory())
                                unseal(full);
                        }
                    };
                    if (existsSync(stagingDir))
                        unseal(stagingDir);
                }
                const remaining = lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false });
                if (remaining && entryId(remaining) === entryId(privateDir))
                    rmSync(stagingDir, { recursive: true, force: true });
            }
        }
        finally {
            if (storeFd !== null)
                closeSync(storeFd);
        }
    }
    finally {
        native?.lib.close();
    }
}
function publish(plan, store, paths) {
    const target = plan.identity.target;
    const published = (before) => ({
        target, absoluteTarget: path.join(paths.location, plan.identity.digest),
        assertCurrent() {
            if (!isDeepStrictEqual(checkPublication(plan, store, paths), before))
                store.reject('modified-artifact', target);
        },
    });
    const initial = checkPublication(plan, store, paths);
    if (initial.status === 'verified')
        return published(initial);
    let access;
    const unavailable = `${target}: atomic artifact publication is unavailable on this runtime`;
    try {
        access = artifactDirectoryAccess();
    }
    catch (cause) {
        throw new Error(unavailable, { cause });
    }
    if (!access)
        return publishDirect(plan, store, paths, initial.scope, unavailable, published);
    const scope = initial.scope;
    try {
        const fd = openStore(scope, paths);
        try {
            function check() {
                if (!isDeepStrictEqual(locateStore(paths), scope))
                    return store.reject('outside-store', target);
                const result = inspectSnapshot(plan, access, fd, scope);
                if (!isDeepStrictEqual(locateStore(paths), scope))
                    return store.reject('outside-store', target);
                if (result.status === 'conflict')
                    return rejectPublication(store, result, target);
                if (result.status === 'incomplete')
                    return store.reject('modified-artifact', target);
                return result;
            }
            const current = check();
            if (current.status === 'verified')
                return published(current);
            const name = `.artifact-${randomUUID()}`;
            access.mkdir(fd, name, 0o700);
            const staging = access.openDirectory(fd, name);
            const privateDir = fstatSync(staging, { bigint: true });
            // Only the publisher's OS identity can replace a name inside this directory.
            if (Number(privateDir.uid) !== process.geteuid?.() || (privateDir.mode & 511n) !== 448n) {
                closeSync(staging);
                const remaining = access.entry(fd, name);
                if (remaining && typeof remaining !== 'string' && entryId(remaining) === entryId(privateDir))
                    access.remove(fd, name, true);
                throw new Error(`${target}: artifact staging is not private`);
            }
            try {
                access.mkdir(staging, 'snapshot', 0o700);
                const snapshot = access.openDirectory(staging, 'snapshot');
                try {
                    for (const [index, [rel]] of plan.rows.entries())
                        writeStaged(access, snapshot, rel.split('/'), plan.entries[index]);
                    sealStaged(access, snapshot, false);
                    const staged = fstatSync(snapshot, { bigint: true });
                    if (inspectContents(plan, access, staging, 'snapshot', staged, scope).status !== 'verified')
                        return store.reject('modified-artifact', target);
                    const latest = check();
                    if (latest.status === 'verified')
                        return published(latest);
                    if (!sameEntry(access.entry(staging, 'snapshot'), staged))
                        return store.reject('modified-artifact', target);
                    const renamed = access.publish(staging, 'snapshot', fd, plan.identity.digest);
                    if (renamed)
                        fchmodSync(snapshot, 0o555);
                    const actual = check();
                    if (!renamed && actual.status === 'missing')
                        throw new Error(`${target}: exclusive artifact rename failed`);
                    if (actual.status !== 'verified')
                        return store.reject('modified-artifact', target);
                    return published(actual);
                }
                finally {
                    closeSync(snapshot);
                }
            }
            finally {
                try {
                    cleanStaging(access, staging);
                    const remaining = access.entry(fd, name);
                    if (remaining && typeof remaining !== 'string' && entryId(remaining) === entryId(privateDir))
                        access.remove(fd, name, true);
                }
                finally {
                    closeSync(staging);
                }
            }
        }
        finally {
            closeSync(fd);
        }
    }
    finally {
        access.close();
    }
}
export function artifactLayout(groups, store) {
    if (groups.some(group => !isInnerRelPath(group)))
        throw new TypeError('Expected relative artifact groups');
    const group = (rel) => artifactGroup(groups, rel);
    const reject = store.reject ?? ((reason, location, files) => {
        throw new Error(`${location}: ${reason}${files?.length ? ` (${files.join(', ')})` : ''}`);
    });
    const trusted = store.trustedArtifacts;
    if (!trusted || typeof trusted.path !== 'string' || !path.isAbsolute(trusted.path)
        || path.resolve(trusted.path) !== trusted.path || trusted.path.includes('\0')
        || typeof trusted.dev !== 'string' || !/^(?:0|[1-9]\d*)$/.test(trusted.dev)
        || typeof trusted.ino !== 'string' || !/^(?:0|[1-9]\d*)$/.test(trusted.ino))
        throw new TypeError('Expected previously confirmed physical artifact directory identity');
    const options = { ...store, trustedArtifacts: { ...trusted }, reject };
    const plan = (name, entries) => {
        if (!groups.includes(name))
            throw new TypeError(`Unknown artifact group: ${name}`);
        return planArtifact(name, entries, group, options);
    };
    return {
        group,
        identify: (name, entries) => plan(name, entries)?.identity ?? null,
        verifyPublished(name, entries, target) {
            let artifact;
            try {
                artifact = plan(name, entries);
            }
            catch (error) {
                if (error instanceof TypeError)
                    return conflict('unverifiable-identity');
                throw error;
            }
            if (!artifact)
                return conflict('unverifiable-identity');
            if (typeof target !== 'string' || !target || target.includes('\0')
                || (target !== artifact.identity.target && target.split(/[\\/]/).includes('..')))
                return conflict('address-mismatch');
            const absolute = path.resolve(target);
            const paths = storePath(options);
            const before = inspect(artifact, absolute, paths);
            if (before.status === 'conflict')
                return before;
            const identity = artifact.identity;
            const assertCurrent = () => {
                if (!isDeepStrictEqual(inspect(artifact, absolute, paths), before))
                    throw new Error(`${identity.target}: published artifact changed`);
            };
            return before.status === 'incomplete'
                ? { status: before.status, identity, missing: Object.freeze([...before.missing]), assertCurrent }
                : { status: before.status, identity, assertCurrent };
        },
        prepare(name, entries) {
            const artifact = plan(name, entries);
            return artifact ? publish(artifact, options, storePath(options)).target : null;
        },
        commit: (root, staged, old, mutations) => commitLayout(root, staged, old, groups, group, options, mutations),
    };
}
export const artifactGroup = (groups, rel) => groups.find((prefix) => rel.startsWith(`${prefix}/`)) ?? null;
function commitLayout(root, staged, old, candidates, sharedGroup, store, mutations) {
    const checkout = path.resolve(root);
    const groups = candidates.filter((group) => staged.some((entry) => sharedGroup(entry.rel) === group)
        || Object.keys(old.files).some((rel) => sharedGroup(rel) === group));
    const paths = storePath(store);
    if (groups.length) {
        const scope = locateStore(paths);
        if ('status' in scope)
            return rejectPublication(store, scope, store.artifacts);
    }
    const plan = groups.map((group) => ({
        group, old: validateOld(checkout, group, old, store),
        artifact: planArtifact(group, staged, sharedGroup, store),
        published: null,
    }));
    for (const { artifact } of plan)
        if (artifact)
            checkPublication(artifact, store, paths);
    for (const item of plan)
        if (item.artifact)
            item.published = publish(item.artifact, store, paths);
    const switched = [];
    try {
        for (const item of plan) {
            const destination = path.join(checkout, item.group);
            const target = item.published?.absoluteTarget ?? null;
            const unchanged = target && item.old && lstatSync(destination).isSymbolicLink()
                && realpathSync(destination) === realpathSync(target);
            item.published?.assertCurrent();
            if (unchanged)
                continue;
            if (mutations)
                mutations.bind(destination, target);
            else
                switched.push({ destination, binding: switchDirectoryBinding(destination, target, { hadOld: item.old }) });
        }
    }
    catch (error) {
        for (const { binding } of switched.reverse())
            binding.rollback();
        throw error;
    }
    return {
        links: plan.map((item) => ({ rel: toPosix(item.group), target: item.published?.target ?? null })),
        finalize() {
            for (const { binding } of switched)
                binding.finalize();
            for (const item of switched) {
                let dir = path.dirname(item.destination);
                while (dir !== checkout && path.relative(checkout, dir) && existsSync(dir) && !readdirSync(dir).length) {
                    rmdirSync(dir);
                    dir = path.dirname(dir);
                }
            }
        },
        rollback() {
            for (const { binding } of [...switched].reverse())
                binding.rollback();
        },
    };
}
