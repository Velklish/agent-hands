import { closeSync, constants, fstatSync } from 'node:fs';
import { getSystemErrorName } from 'node:util';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const eventOnly = 0x00008000;
const closeOnExec = 0x01000000;
const removeDirectory = 0x0080;
const renameExclusive = 0x00000004;
const cString = (name) => Buffer.from(name + '\0');
export function artifactDirectoryAccess() {
    const runtime = process.platform === 'darwin' && process.arch === 'arm64' ? process.getBuiltinModule('node:ffi') : undefined;
    if (!runtime)
        return;
    const ffi = runtime;
    // __openat is the fixed-arity entry used by Darwin's variadic openat wrapper.
    const { lib, functions: ops } = ffi.dlopen(null, {
        __openat: { arguments: ['i32', 'pointer', 'i32', 'u16'], return: 'i32' },
        __error: { arguments: [], return: 'pointer' },
        mkdirat: { arguments: ['i32', 'pointer', 'u16'], return: 'i32' },
        unlinkat: { arguments: ['i32', 'pointer', 'i32'], return: 'i32' },
        readlinkat: { arguments: ['i32', 'pointer', 'pointer', 'u64'], return: 'i64' },
        fdopendir: { arguments: ['i32'], return: 'pointer' },
        readdir: { arguments: ['pointer'], return: 'pointer' },
        closedir: { arguments: ['pointer'], return: 'i32' },
        renameatx_np: { arguments: ['i32', 'pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
    });
    const error = (operation) => {
        const code = getSystemErrorName(-ffi.getInt32(ops.__error()));
        return Object.assign(new Error(`${operation}: ${code}`), { code });
    };
    const open = (parent, name, flags, mode = 0) => {
        const fd = ops.__openat(parent, cString(name), flags | closeOnExec, mode);
        if (fd < 0)
            throw error('openat');
        return fd;
    };
    function entry(parent, name) {
        let fd;
        try {
            fd = open(parent, name, eventOnly | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        }
        catch (failure) {
            const code = failure.code;
            if (code === 'ENOENT')
                return;
            if (code !== 'ELOOP')
                throw failure;
            const buffer = Buffer.alloc(1024);
            const size = ops.readlinkat(parent, cString(name), buffer, BigInt(buffer.length));
            if (size < 0n)
                throw error('readlinkat');
            if (size === BigInt(buffer.length))
                throw new Error('Artifact link target is too long');
            return buffer.toString('utf8', 0, Number(size));
        }
        try {
            return fstatSync(fd, { bigint: true });
        }
        finally {
            closeSync(fd);
        }
    }
    function names(parent) {
        const fd = open(parent, '.', directoryFlags);
        const handle = ops.fdopendir(fd);
        if (!handle) {
            const failure = error('fdopendir');
            closeSync(fd);
            throw failure;
        }
        try {
            const names = [];
            const errorAddress = ops.__error();
            for (;;) {
                ffi.setInt32(errorAddress, 0, 0);
                const item = ops.readdir(handle);
                if (!item) {
                    if (ffi.getInt32(errorAddress))
                        throw error('readdir');
                    return names.sort();
                }
                // Darwin arm64 struct dirent has d_namlen at byte 18 and d_name at byte 21.
                const length = ffi.getUint16(item, 18);
                if (length === 0 || length >= 1024)
                    throw new Error('Invalid artifact directory entry');
                const bytes = ffi.toBuffer(item + 21n, length, true);
                const name = bytes.toString('utf8');
                if (/[/\0]/.test(name) || !bytes.equals(Buffer.from(name)))
                    throw new Error('Invalid artifact filename');
                if (name !== '.' && name !== '..')
                    names.push(name);
            }
        }
        finally {
            ops.closedir(handle);
        }
    }
    return {
        entry, names,
        openDirectory: (parent, name) => open(parent, name, directoryFlags),
        openFile: (parent, name) => open(parent, name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
        createFile: (parent, name) => open(parent, name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666),
        mkdir(parent, name, mode, existOK = false) {
            if (ops.mkdirat(parent, cString(name), mode) === 0)
                return;
            const failure = error('mkdirat');
            if (!existOK || failure.code !== 'EEXIST')
                throw failure;
        },
        remove(parent, name, directory) {
            if (ops.unlinkat(parent, cString(name), directory ? removeDirectory : 0) !== 0)
                throw error('unlinkat');
        },
        publish(staging, name, store, digest) {
            return ops.renameatx_np(staging, cString(name), store, cString(digest), renameExclusive) === 0;
        },
        close: () => lib.close(),
    };
}
