// The parent passes an opened directory as fd 3. This short-lived process can
// change cwd to that descriptor without affecting other users of the package.
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
if (process.permission)
    throw new Error('Protected hook publication unavailable');
const ffi = process.getBuiltinModule('node:ffi');
if (!ffi)
    throw new Error('Protected hook publication unavailable');
const { fchdir } = ffi.dlopen(null, { fchdir: { arguments: ['i32'], return: 'i32' } }).functions;
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
function identity(fd) {
    const stat = fstatSync(fd, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}
function enter(fd) {
    if (fchdir(fd) !== 0)
        throw new Error('Protected directory changed');
    return identity(fd);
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
const { parts, ancestorIndex, ancestorId, mode, hasImage } = JSON.parse(process.argv[2]);
let parentId = enter(3);
for (let index = 0; index <= parts.length; index++) {
    if (index === ancestorIndex && parentId !== ancestorId)
        throw new Error('Protected directory changed');
    if (index === parts.length)
        break;
    const name = parts[index];
    if (!name || name === '.' || name === '..' || name.includes('/'))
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
    const fd = openSync(name, flags);
    try {
        parentId = enter(fd);
    }
    finally {
        closeSync(fd);
    }
}
const directory = mkdtempSync('.layout-');
const stage = openSync(directory, flags);
const attr = fstatSync(stage);
if (attr.uid !== process.getuid?.() || (attr.mode & 0o077))
    throw new Error('Private staging directory required');
const directoryId = enter(stage);
let imageId = null;
if (hasImage) {
    const fd = openSync('image', constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
        writeFileSync(fd, readFileSync(0));
        fchmodSync(fd, mode);
        imageId = identity(fd);
    }
    finally {
        closeSync(fd);
    }
}
process.stdout.write(JSON.stringify({ parentId, directory, directoryId, imageId }));
