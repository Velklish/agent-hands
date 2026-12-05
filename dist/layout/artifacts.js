import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, mkdirSync, mkdtempSync, writeFileSync, chmodSync, rmdirSync, } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256, toPosix, isInside, isInnerRelPath, switchDirectoryBinding, sealSnapshot, removeTemporarySnapshot } from './fs.js';
const conflict = (code) => ({ status: 'conflict', code });
const errno = (error) => error.code;
const stats = { bigint: true, throwIfNoEntry: false };
const entryId = (stat) => `${stat.dev}:${stat.ino}`;
const preimage = (stat) => `${entryId(stat)}:${stat.mode}:${stat.size}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}`;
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
function linkConflict(file, scope) {
    const target = linkTarget(file);
    if (typeof target !== 'string')
        return target.code;
    return inside(scope.location, target) ? 'modified-artifact' : 'outside-store';
}
function matchesFile(file, before, [rel, hash, mode]) {
    if (!before.isFile() || before.nlink !== 1n)
        return false;
    if (path.relative(file, realpathSync(file)) !== '')
        return false;
    if (process.platform !== 'win32') {
        // sealSnapshot preserves the mode of .git entries and seals everything else.
        const expected = rel.split('/').includes('.git') ? mode & execBits : (mode & execBits) ? execBits : 0;
        if ((Number(before.mode) & execBits) !== expected)
            return false;
    }
    const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(file, flags);
    try {
        return preimage(fstatSync(fd, { bigint: true })) === preimage(before)
            && sha256(readFileSync(fd)) === hash
            && preimage(fstatSync(fd, { bigint: true })) === preimage(before)
            && preimage(lstatSync(file, { bigint: true })) === preimage(before);
    }
    finally {
        closeSync(fd);
    }
}
function inspectContents(plan, physical, entry, scope) {
    if (entry.isSymbolicLink())
        return conflict(linkConflict(physical, scope));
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
            const current = lstatSync(file, { bigint: true });
            const row = pending.get(rel);
            if (!row && !plan.parents.has(rel))
                return 'foreign-artifact-files';
            if (current.isSymbolicLink())
                return linkConflict(file, scope);
            if (row) {
                if (!matchesFile(file, current, row))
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
        if (preimage(lstatSync(dir, { bigint: true })) !== preimage(before))
            return 'unverifiable-identity';
    };
    const issue = visit(physical, '', entry);
    if (issue)
        return conflict(issue);
    const missing = [...pending.keys()];
    return { status: missing.length ? 'incomplete' : 'verified', scope, preimages, missing };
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
        const entry = lstatSync(physical, stats);
        const result = entry ? inspectContents(plan, physical, entry, scope) : { status: 'missing', scope };
        if (!isDeepStrictEqual(locateStore(store), scope))
            return conflict('unverifiable-identity');
        return result;
    }
    catch (error) {
        if (errno(error) === 'ELOOP')
            return conflict('broken-link');
        if (errno(error) === 'ENOTDIR')
            return conflict('not-directory');
        return conflict('unreadable');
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
function exclusivePublication(target) {
    const unavailable = `${target}: atomic artifact publication is unavailable on this runtime`;
    const ffi = process.platform === 'darwin' && process.arch === 'arm64' ? process.getBuiltinModule('node:ffi') : undefined;
    if (!ffi)
        throw new Error(unavailable);
    try {
        return ffi.dlopen(null, {
            renameatx_np: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
        });
    }
    catch (cause) {
        throw new Error(unavailable, { cause });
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
    const current = checkPublication(plan, store, paths);
    if (current.status === 'verified')
        return published(current);
    const exclusive = exclusivePublication(target);
    let fd;
    let temporary;
    let temporaryId;
    try {
        fd = openSync(current.scope.location, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        if (entryId(fstatSync(fd, { bigint: true })) !== current.scope.id
            || !isDeepStrictEqual(locateStore(paths), current.scope))
            store.reject('outside-store', target);
        temporary = mkdtempSync(path.join(current.scope.location, '.artifact-'));
        temporaryId = entryId(lstatSync(temporary, { bigint: true }));
        for (const [index, [rel, , mode]] of plan.rows.entries()) {
            const file = path.join(temporary, rel);
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, plan.entries[index].buf, { flag: 'wx' });
            if (mode && process.platform !== 'win32')
                chmodSync(file, lstatSync(file).mode | (mode & 0o7777));
        }
        sealSnapshot(temporary);
        const staged = lstatSync(temporary, { bigint: true });
        if (entryId(staged) !== temporaryId || inspectContents(plan, temporary, staged, current.scope).status !== 'verified')
            store.reject('modified-artifact', target);
        const latest = checkPublication(plan, store, paths);
        if (!isDeepStrictEqual(latest.scope, current.scope))
            store.reject('modified-artifact', target);
        if (latest.status === 'verified')
            return published(latest);
        // Darwin's RENAME_EXCL keeps an occupied target intact. Both names are relative to the verified directory fd.
        const renamed = exclusive.functions.renameatx_np(fd, Buffer.from(path.basename(temporary) + '\0'), fd, Buffer.from(plan.identity.digest + '\0'), 0x00000004);
        const actual = checkPublication(plan, store, paths);
        if (renamed !== 0 && actual.status === 'missing')
            throw new Error(`${target}: exclusive artifact rename failed`);
        if (actual.status !== 'verified' || !isDeepStrictEqual(actual.scope, current.scope))
            return store.reject('modified-artifact', target);
        return published(actual);
    }
    finally {
        try {
            if (temporary && temporaryId && isDeepStrictEqual(locateStore(paths), current.scope)) {
                const remaining = lstatSync(temporary, stats);
                if (remaining?.isDirectory() && entryId(remaining) === temporaryId)
                    removeTemporarySnapshot(temporary);
            }
        }
        finally {
            try {
                if (fd !== undefined)
                    closeSync(fd);
            }
            finally {
                exclusive.lib.close();
            }
        }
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
