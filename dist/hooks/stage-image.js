// The helper can change cwd to inherited directory descriptors without
// affecting the process that owns the transaction.
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
if (process.permission)
    throw new Error('Protected hook publication unavailable');
const ffi = process.getBuiltinModule('node:ffi');
if (!ffi)
    throw new Error('Protected hook publication unavailable');
const { fchdir } = ffi.dlopen(null, { fchdir: { arguments: ['i32'], return: 'i32' } }).functions;
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
function identity(stat) {
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}
function statFd(fd) {
    return fstatSync(fd, { bigint: true });
}
function enter(fd) {
    if (fchdir(fd) !== 0)
        throw new Error('Protected directory changed');
    return identity(statFd(fd));
}
if (process.argv[2] === '--probe') {
    const fd = openSync('.', flags);
    try {
        enter(fd);
    }
    finally {
        closeSync(fd);
    }
    writeFileSync(1, 'ready');
    process.exit(0);
}
function stage({ fd, parts, ancestorIndex, ancestorId, mode }, bytes) {
    let parentId = enter(fd);
    for (let index = 0; index <= parts.length; index++) {
        if (index === ancestorIndex && parentId !== ancestorId)
            throw new Error('Protected directory changed');
        if (index === parts.length)
            break;
        const name = parts[index];
        if (!name || name === '.' || name === '..' || /[/\0]/.test(name))
            throw new Error('Invalid stage path');
        if (index >= ancestorIndex) {
            try {
                mkdirSync(name);
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
            }
        }
        const next = openSync(name, flags);
        try {
            parentId = enter(next);
        }
        finally {
            closeSync(next);
        }
    }
    const directory = mkdtempSync('.layout-');
    const reserve = openSync(directory, flags);
    try {
        const stat = statFd(reserve);
        if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 63n) !== 0n)
            throw new Error('Private staging directory required');
        const proof = { parentId, directory, directoryId: enter(reserve), imageId: null, imageSize: null, imageMode: null };
        if (bytes !== null) {
            const file = openSync('image', constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
                writeFileSync(file, bytes);
                fchmodSync(file, mode);
                const written = statFd(file);
                proof.imageId = identity(written);
                proof.imageSize = Number(written.size);
                proof.imageMode = Number(written.mode & 511n);
            }
            finally {
                closeSync(file);
            }
        }
        return proof;
    }
    finally {
        closeSync(reserve);
    }
}
// A length-prefixed JSON header maps each job to an inherited fd and a byte
// count. Raw payloads follow in order. A null count reserves an empty slot.
const input = readFileSync(0);
let offset = 4 + input.readUInt32LE(0);
const jobs = JSON.parse(input.toString('utf8', 4, offset));
const proofs = jobs.map(job => {
    const start = offset;
    offset += job.size ?? 0;
    if (offset > input.length)
        throw new Error('Incomplete staging input');
    return stage(job, job.size === null ? null : input.subarray(start, offset));
});
if (offset !== input.length)
    throw new Error('Unexpected staging input');
writeFileSync(1, JSON.stringify(proofs));
