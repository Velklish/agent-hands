// Protected hook publication across Darwin arm64 (renameatx_np), Linux (renameat2),
// and portable runtimes (Windows / macOS x64) with verified preimages and exclusive staging.
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, writeFileSync, } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const swap = 2, exclusive = 4, noFollowAny = 16;
const linuxNoReplace = 1, linuxExchange = 2;
const requiredCapabilities = 0x00040000 | 0x00080000;
const unsupported = () => new Error('Protected hook publication unavailable');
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
function nativeLibrary() {
    const mode = platformMode();
    if (mode === 'portable')
        throw unsupported();
    try {
        const ffi = process.getBuiltinModule('node:ffi');
        if (ffi) {
            if (mode === 'darwin-arm64') {
                return {
                    mode,
                    ...ffi.dlopen(null, {
                        fchdir: { arguments: ['i32'], return: 'i32' },
                        getattrlist: { arguments: ['pointer', 'pointer', 'pointer', 'u64', 'u32'], return: 'i32' },
                        renameatx_np: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
                    }),
                };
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
export function qualifyStagingHelper() {
    const mode = platformMode();
    if (mode === 'portable')
        return { binary: process.execPath, cwd: process.cwd(), env: { ...process.env }, portable: true };
    const runtime = { binary: process.execPath, cwd: process.cwd(), env: { ...process.env } };
    const check = spawnSync(runtime.binary, [helperScript, '--probe'], { cwd: runtime.cwd, env: runtime.env,
        stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
    if (check.status !== 0 || check.stdout !== 'ready')
        throw unsupported();
    return runtime;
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
    const directoryIdValue = directoryId(stageStat);
    let imageId = null;
    if (value !== null) {
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
        const fd = openSync(path.join(stageDir, 'image'), flags, 0o600);
        try {
            writeFileSync(fd, value);
            if (process.platform !== 'win32')
                fchmodSync(fd, mode);
            imageId = directoryId(fstatSync(fd, { bigint: true }));
        }
        finally {
            closeSync(fd);
        }
    }
    return { parentId, directory: path.basename(stageDir), directoryId: directoryIdValue, imageId };
}
export function stageImage(parent, ancestor, workspace, value, mode) {
    const platform = platformMode();
    const within = workspace && path.relative(workspace.directory, ancestor.directory);
    const anchor = workspace && within !== undefined && within !== '..' && !within.startsWith('..' + path.sep) ? workspace : ancestor;
    const components = (directory) => path.relative(anchor.directory, directory).split(path.sep).filter(Boolean);
    const parts = components(parent);
    const ancestorIndex = components(ancestor.directory).length;
    if (platform === 'portable' || workspace?.helper?.portable) {
        return stageImagePortable(anchor, parts, ancestorIndex, ancestor.id, value, mode);
    }
    const fd = openSync(anchor.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(fd, { bigint: true });
        if (anchor.id !== directoryId(stat))
            throw new Error('Protected directory changed');
        const options = { parts, ancestorIndex, ancestorId: ancestor.id, mode, hasImage: value !== null };
        const runtime = workspace?.helper ?? qualifyStagingHelper();
        const child = spawnSync(runtime.binary, [helperScript, JSON.stringify(options)], { cwd: runtime.cwd, env: runtime.env,
            stdio: ['pipe', 'pipe', 'pipe', fd], input: value ?? '', encoding: 'utf8' });
        if (child.status !== 0)
            throw new Error('Protected staging failed');
        return JSON.parse(child.stdout);
    }
    finally {
        closeSync(fd);
    }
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
