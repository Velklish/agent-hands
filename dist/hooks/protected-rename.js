// Darwin sys/attr.h and sys/stdio.h. Query both capability and validity bits on the
// actual volume before creating the writer lock, a journal or a staging directory.
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const swap = 2, exclusive = 4, noFollowAny = 16;
const requiredCapabilities = 0x00040000 | 0x00080000;
const unsupported = () => new Error('Protected hook publication unavailable');
function nativeLibrary() {
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || process.permission)
        throw unsupported();
    try {
        const ffi = process.getBuiltinModule('node:ffi');
        if (ffi)
            return ffi.dlopen(null, {
                fchdir: { arguments: ['i32'], return: 'i32' },
                getattrlist: { arguments: ['pointer', 'pointer', 'pointer', 'u64', 'u32'], return: 'i32' },
                renameatx_np: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
            });
    }
    catch { /* Runtime or native symbols unavailable. */ }
    throw unsupported();
}
let library;
function pathname(file) {
    if (file.includes('\0') || Buffer.from(file).toString() !== file)
        throw unsupported();
    return Buffer.from(file + '\0');
}
export function assertProtectedVolume(files) {
    library ??= nativeLibrary();
    const directories = new Set();
    for (const file of files) {
        let dir = path.dirname(file);
        while (!lstatSync(dir, { throwIfNoEntry: false }))
            dir = path.dirname(dir);
        directories.add(dir);
    }
    for (const dir of directories) {
        const attributes = Buffer.alloc(24);
        attributes.writeUInt16LE(5); // ATTR_BIT_MAP_COUNT
        attributes.writeUInt32LE(0x80020000, 8); // ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES
        const reply = Buffer.alloc(36);
        if (library.functions.getattrlist(pathname(dir), attributes, reply, 36n, 0) !== 0 ||
            reply.readUInt32LE() !== reply.length ||
            (reply.readUInt32LE(8) & reply.readUInt32LE(24) & requiredCapabilities) !== requiredCapabilities)
            throw unsupported();
    }
}
const helperScript = fileURLToPath(new URL('./stage-image.js', import.meta.url));
export function qualifyStagingHelper() {
    const runtime = { binary: process.execPath, cwd: process.cwd(), env: { ...process.env } };
    const check = spawnSync(runtime.binary, [helperScript, '--probe'], { cwd: runtime.cwd, env: runtime.env,
        stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
    if (check.status !== 0 || check.stdout !== 'ready')
        throw unsupported();
    return runtime;
}
export function stageImage(parent, ancestor, workspace, value, mode) {
    const within = workspace && path.relative(workspace.directory, ancestor.directory);
    const anchor = workspace && within !== undefined && within !== '..' && !within.startsWith('..' + path.sep) ? workspace : ancestor;
    const components = (directory) => path.relative(anchor.directory, directory).split(path.sep).filter(Boolean);
    const fd = openSync(anchor.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(fd, { bigint: true });
        if (anchor.id !== [stat.dev, stat.ino, stat.birthtimeNs].join(':'))
            throw new Error('Protected directory changed');
        const options = { parts: components(parent), ancestorIndex: components(ancestor.directory).length,
            ancestorId: ancestor.id, mode, hasImage: value !== null };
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
    const relative = (file) => {
        const rel = path.relative(anchor.directory, file);
        if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
            throw unsupported();
        return pathname(rel);
    };
    const src = relative(from), dst = relative(to);
    const fd = openSync(anchor.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(fd, { bigint: true });
        if (anchor.id !== `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`)
            throw new Error('Protected directory changed');
        if (library.functions.renameatx_np(fd, src, fd, dst, noFollowAny | (exchange ? swap : exclusive)) !== 0)
            throw new Error('Protected hook publication conflict');
    }
    finally {
        closeSync(fd);
    }
}
