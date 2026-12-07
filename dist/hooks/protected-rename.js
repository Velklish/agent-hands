// Protected hook publication across Darwin arm64 (renameatx_np), Linux (renameat2),
// and portable runtimes (Windows / macOS x64) with verified preimages and exclusive staging.
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, writeFileSync, writeSync, } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const swap = 2, exclusive = 4, noFollowAny = 16;
const linuxNoReplace = 1, linuxExchange = 2;
const requiredCapabilities = 0x00040000 | 0x00080000;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const darwinCloseOnExec = 0x01000000;
const darwinRemoveDirectory = 0x0080;
const stagingAlphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const unsupported = () => new Error('Protected hook publication unavailable');
const directoryChanged = () => new Error('Protected directory changed');
const stagingFailed = () => new Error('Protected staging failed');
function platformMode() {
    if (process.permission)
        throw unsupported();
    if (process.platform === 'darwin' && process.arch === 'arm64')
        return 'darwin-arm64';
    if (process.platform === 'linux')
        return 'linux';
    if (process.platform === 'win32' || process.platform === 'darwin')
        return 'portable';
    throw unsupported();
}
function darwinStaging(ffi) {
    try {
        // Darwin's public openat is variadic. __openat has a fixed signature.
        const { lib, functions } = ffi.dlopen(null, {
            __openat: { arguments: ['i32', 'pointer', 'i32', 'u16'], return: 'i32' },
            mkdirat: { arguments: ['i32', 'pointer', 'u16'], return: 'i32' },
            __error: { arguments: [], return: 'pointer' },
            unlinkat: { arguments: ['i32', 'pointer', 'i32'], return: 'i32' },
        });
        return { lib, functions, errno: () => ffi.getInt32(functions.__error(), 0) };
    }
    catch { /* The staging helper only needs fchdir. */ }
}
function nativeLibrary() {
    const mode = platformMode();
    if (mode === 'portable')
        throw unsupported();
    try {
        const ffi = process.getBuiltinModule('node:ffi');
        if (ffi) {
            if (mode === 'darwin-arm64') {
                const native = ffi.dlopen(null, {
                    getattrlist: { arguments: ['pointer', 'pointer', 'pointer', 'u64', 'u32'], return: 'i32' },
                    renameatx_np: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
                });
                return { mode, ...native, staging: darwinStaging(ffi) };
            }
            return {
                mode,
                ...ffi.dlopen(null, {
                    fchdir: { arguments: ['i32'], return: 'i32' },
                    renameat2: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
                }),
            };
        }
    }
    catch { /* Runtime or native symbols unavailable. */ }
    throw unsupported();
}
let library;
function getLibrary() {
    const mode = platformMode();
    if (!library || library.mode !== mode)
        library = nativeLibrary();
    return library;
}
function pathname(file) {
    if (file.includes('\0') || Buffer.from(file).toString() !== file)
        throw unsupported();
    return Buffer.from(file + '\0');
}
function directoryId(stat) {
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
function assertRelativeSegmentsSafe(anchor, target) {
    const rel = path.relative(anchor, target);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
        throw unsupported();
    const segments = rel.split(path.sep);
    let cur = anchor;
    for (let i = 0; i < segments.length - 1; i++) {
        cur = path.join(cur, segments[i]);
        const st = lstatSync(cur, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isDirectory())
            throw new Error('Protected directory changed');
    }
    return rel;
}
export function assertProtectedVolume(files) {
    const mode = platformMode();
    const directories = new Set();
    for (const file of files) {
        let dir = path.dirname(file);
        while (!lstatSync(dir, { throwIfNoEntry: false }))
            dir = path.dirname(dir);
        if (lstatSync(dir).isSymbolicLink())
            throw unsupported();
        directories.add(dir);
    }
    if (mode === 'portable')
        return;
    const native = getLibrary();
    if (native.mode !== 'darwin-arm64')
        return;
    for (const dir of directories) {
        const attributes = Buffer.alloc(24);
        attributes.writeUInt16LE(5); // ATTR_BIT_MAP_COUNT
        attributes.writeUInt32LE(0x80020000, 8); // ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES
        const reply = Buffer.alloc(36);
        if (native.functions.getattrlist(pathname(dir), attributes, reply, 36n, 0) !== 0 ||
            reply.readUInt32LE() !== reply.length ||
            (reply.readUInt32LE(8) & reply.readUInt32LE(24) & requiredCapabilities) !== requiredCapabilities)
            throw unsupported();
    }
}
const helperScript = fileURLToPath(new URL('./stage-image.js', import.meta.url));
const probeResults = new Map();
export function qualifyStagingHelper() {
    const mode = platformMode();
    if (mode === 'portable')
        return { mode };
    const native = getLibrary();
    if (native.mode === 'darwin-arm64' && native.staging)
        return { mode: native.mode, access: native.staging };
    const runtime = { mode: 'helper', binary: process.execPath, cwd: process.cwd(), env: { ...process.env } };
    const environment = Object.keys(runtime.env).sort().map(key => [key, runtime.env[key]]);
    const key = createHash('sha256').update(JSON.stringify([runtime.binary, helperScript, runtime.cwd, environment])).digest('hex');
    let ready = probeResults.get(key);
    if (ready === undefined) {
        const check = spawnSync(runtime.binary, [helperScript, '--probe'], { cwd: runtime.cwd, env: runtime.env,
            stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
        ready = check.status === 0 && check.stdout === 'ready';
        if (probeResults.size === 16)
            probeResults.delete(probeResults.keys().next().value);
        probeResults.set(key, ready);
    }
    if (!ready)
        throw unsupported();
    return runtime;
}
function resolveStaging(request, workspace) {
    const { parent, ancestor, value, mode } = request;
    const contains = (base, dir) => {
        const relative = path.relative(base, dir);
        return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    };
    const anchor = workspace && contains(workspace.directory, ancestor.directory) ? workspace : ancestor;
    const components = (directory) => path.relative(anchor.directory, directory).split(path.sep).filter(Boolean);
    const { directory } = ancestor;
    if (!contains(directory, parent))
        throw directoryChanged();
    const parts = components(parent);
    return { anchor, parts, ancestorIndex: components(directory).length, ancestorId: ancestor.id, value, mode };
}
function stageImageDarwin(access, { anchor, parts, ancestorIndex, ancestorId, value, mode }) {
    const { __openat, mkdirat, unlinkat } = access.functions;
    const { ENOENT, EEXIST } = osConstants.errno;
    const flags = directoryFlags | darwinCloseOnExec;
    // Validate each component before opening or creating any directories.
    const names = parts.map(pathname);
    let parent = openSync(anchor.directory, flags);
    try {
        let parentId = directoryId(fstatSync(parent, { bigint: true }));
        if (parentId !== anchor.id)
            throw directoryChanged();
        for (let index = 0; index <= names.length; index++) {
            if (index === ancestorIndex && parentId !== ancestorId)
                throw directoryChanged();
            if (index === names.length)
                break;
            const name = names[index];
            let next = __openat(parent, name, flags, 0);
            if (next < 0) {
                const errno = access.errno();
                if (errno !== ENOENT || index < ancestorIndex)
                    throw stagingFailed();
                if (mkdirat(parent, name, 0o777) < 0 && access.errno() !== EEXIST)
                    throw stagingFailed();
                next = __openat(parent, name, flags, 0);
                if (next < 0) {
                    access.errno();
                    throw stagingFailed();
                }
            }
            const previous = parent;
            parent = next;
            closeSync(previous);
            parentId = directoryId(fstatSync(parent, { bigint: true }));
        }
        for (let attempt = 0; attempt < 8; attempt++) {
            let suffix = randomInt(stagingAlphabet.length ** 6);
            let directory = '.layout-';
            for (let index = 0; index < 6; index++) {
                directory += stagingAlphabet[suffix % stagingAlphabet.length];
                suffix = Math.floor(suffix / stagingAlphabet.length);
            }
            const name = pathname(directory);
            if (mkdirat(parent, name, 0o700) < 0) {
                if (access.errno() === EEXIST)
                    continue;
                throw stagingFailed();
            }
            const image = pathname('image');
            let stage = -1;
            let created = false;
            let complete = false;
            try {
                stage = __openat(parent, name, flags, 0);
                if (stage < 0) {
                    access.errno();
                    throw stagingFailed();
                }
                const stat = fstatSync(stage, { bigint: true });
                if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 63n) !== 0n)
                    throw new Error('Private staging directory required');
                const proof = { parentId, directory, directoryId: directoryId(stat),
                    imageId: null, imageSize: null, imageMode: null };
                if (value !== null) {
                    const file = __openat(stage, image, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
                        constants.O_NOFOLLOW | darwinCloseOnExec, 0o600);
                    if (file < 0) {
                        access.errno();
                        throw stagingFailed();
                    }
                    created = true;
                    try {
                        const bytes = Buffer.from(value);
                        for (let offset = 0; offset < bytes.length;) {
                            const count = writeSync(file, bytes, offset, bytes.length - offset);
                            if (!count)
                                throw stagingFailed();
                            offset += count;
                        }
                        fchmodSync(file, mode);
                        const written = fstatSync(file, { bigint: true });
                        proof.imageId = directoryId(written);
                        proof.imageSize = Number(written.size);
                        proof.imageMode = Number(written.mode & 511n);
                    }
                    finally {
                        closeSync(file);
                    }
                }
                complete = true;
                return proof;
            }
            finally {
                if (!complete) {
                    if (created && unlinkat(stage, image, 0) < 0)
                        access.errno();
                    if (unlinkat(parent, name, darwinRemoveDirectory) < 0)
                        access.errno();
                }
                if (stage >= 0)
                    closeSync(stage);
            }
        }
        throw stagingFailed();
    }
    finally {
        closeSync(parent);
    }
}
function stageImagePortable(anchor, parts, ancestorIndex, ancestorId, value, mode) {
    const anchorStat = lstatSync(anchor.directory, { bigint: true, throwIfNoEntry: false });
    if (!anchorStat || anchorStat.isSymbolicLink() || !anchorStat.isDirectory() || directoryId(anchorStat) !== anchor.id)
        throw new Error('Protected directory changed');
    let cur = anchor.directory;
    let parentId = directoryId(anchorStat);
    for (let index = 0; index <= parts.length; index++) {
        if (index === ancestorIndex && parentId !== ancestorId)
            throw new Error('Protected directory changed');
        if (index === parts.length)
            break;
        const name = parts[index];
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\'))
            throw new Error('Invalid stage path');
        cur = path.join(cur, name);
        if (index >= ancestorIndex) {
            try {
                mkdirSync(cur);
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
            }
        }
        const stat = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory())
            throw new Error('Protected directory changed');
        parentId = directoryId(stat);
    }
    const stageDir = mkdtempSync(path.join(cur, '.layout-'));
    if (process.platform !== 'win32')
        chmodSync(stageDir, 0o700);
    const stageStat = lstatSync(stageDir, { bigint: true });
    if (stageStat.isSymbolicLink() || !stageStat.isDirectory() ||
        (process.platform !== 'win32' && (Number(stageStat.uid) !== process.getuid?.() || (Number(stageStat.mode) & 0o077)))) {
        throw new Error('Private staging directory required');
    }
    const proof = { parentId, directory: path.basename(stageDir), directoryId: directoryId(stageStat),
        imageId: null, imageSize: null, imageMode: null };
    if (value !== null) {
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
        const fd = openSync(path.join(stageDir, 'image'), flags, 0o600);
        try {
            writeFileSync(fd, value);
            if (process.platform !== 'win32')
                fchmodSync(fd, mode);
            const written = fstatSync(fd, { bigint: true });
            proof.imageId = directoryId(written);
            proof.imageSize = Number(written.size);
            proof.imageMode = Number(written.mode & 511n);
        }
        finally {
            closeSync(fd);
        }
    }
    return proof;
}
export function stageImages(requests, workspace) {
    platformMode();
    if (!requests.length)
        return [];
    const runtime = workspace?.helper ?? qualifyStagingHelper();
    const jobs = requests.map(request => resolveStaging(request, workspace));
    if (runtime.mode === 'portable')
        return jobs.map(({ anchor, parts, ancestorIndex, ancestorId, value, mode }) => stageImagePortable(anchor, parts, ancestorIndex, ancestorId, value, mode));
    if (runtime.mode === 'darwin-arm64')
        return jobs.map(job => stageImageDarwin(runtime.access, job));
    const anchors = new Map();
    const payloads = [];
    try {
        const options = jobs.map(({ anchor, parts, ancestorIndex, ancestorId, value, mode }) => {
            let inherited = anchors.get(anchor.directory);
            if (!inherited) {
                const fd = openSync(anchor.directory, directoryFlags);
                inherited = { fd, index: 3 + anchors.size };
                anchors.set(anchor.directory, inherited);
                inherited.id = directoryId(fstatSync(fd, { bigint: true }));
            }
            if (inherited.id !== anchor.id)
                throw directoryChanged();
            const bytes = value === null ? null : Buffer.from(value);
            if (bytes)
                payloads.push(bytes);
            return { fd: inherited.index, parts, ancestorIndex, ancestorId, mode, size: bytes?.length ?? null };
        });
        const header = Buffer.from(JSON.stringify(options));
        const length = Buffer.alloc(4);
        length.writeUInt32LE(header.length);
        const child = spawnSync(runtime.binary, [helperScript], { cwd: runtime.cwd, env: runtime.env,
            stdio: ['pipe', 'pipe', 'pipe', ...Array.from(anchors.values(), entry => entry.fd)],
            input: Buffer.concat([length, header, ...payloads]), encoding: 'utf8' });
        if (child.status !== 0)
            throw stagingFailed();
        const proofs = JSON.parse(child.stdout);
        if (proofs.length !== jobs.length)
            throw stagingFailed();
        return proofs;
    }
    finally {
        for (const { fd } of anchors.values())
            closeSync(fd);
    }
}
export function stageImage(parent, ancestor, workspace, value, mode) {
    return stageImages([{ parent, ancestor, value, mode }], workspace)[0];
}
export function protectedRename(from, to, exchange, anchor) {
    const mode = platformMode();
    const relFrom = assertRelativeSegmentsSafe(anchor.directory, from);
    const relTo = assertRelativeSegmentsSafe(anchor.directory, to);
    if (mode === 'portable') {
        const anchorStat = lstatSync(anchor.directory, { bigint: true, throwIfNoEntry: false });
        if (!anchorStat || anchorStat.isSymbolicLink() || !anchorStat.isDirectory() || directoryId(anchorStat) !== anchor.id)
            throw new Error('Protected directory changed');
        if (!exchange) {
            if (lstatSync(to, { throwIfNoEntry: false }))
                throw new Error('Protected hook publication conflict');
            renameSync(from, to);
            return;
        }
        const fromStat = lstatSync(from, { throwIfNoEntry: false });
        const toStat = lstatSync(to, { throwIfNoEntry: false });
        if (!fromStat || fromStat.isSymbolicLink() || !fromStat.isFile() ||
            !toStat || toStat.isSymbolicLink() || !toStat.isFile()) {
            throw new Error('Protected hook publication conflict');
        }
        const backup = path.join(path.dirname(from), `.swap-${randomUUID()}`);
        renameSync(to, backup);
        try {
            renameSync(from, to);
        }
        catch (error) {
            try {
                renameSync(backup, to);
            }
            catch { /* Best-effort restore of displaced target. */ }
            throw error;
        }
        renameSync(backup, from);
        return;
    }
    const native = getLibrary();
    const src = pathname(relFrom), dst = pathname(relTo);
    const fd = openSync(anchor.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(fd, { bigint: true });
        if (anchor.id !== directoryId(stat))
            throw new Error('Protected directory changed');
        const result = native.mode === 'darwin-arm64'
            ? native.functions.renameatx_np(fd, src, fd, dst, noFollowAny | (exchange ? swap : exclusive))
            : native.functions.renameat2(fd, src, fd, dst, exchange ? linuxExchange : linuxNoReplace);
        if (result !== 0)
            throw new Error('Protected hook publication conflict');
    }
    finally {
        closeSync(fd);
    }
}
