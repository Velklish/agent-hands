// Wrap the real system operation in this test process; a success notification
// occurs only after the filesystem has completed the exchange or exclusive move.
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

export function observePublication({before,after}) {
  const getBuiltin = process.getBuiltinModule;
  const directories = new Map();
  const open = fs.openSync;
  fs.openSync = (file,flags,...rest) => {
    const fd = open(file,flags,...rest);
    if (typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) directories.set(fd,file);
    return fd;
  };
  syncBuiltinESMExports();
  process.getBuiltinModule = name => {
    const module = getBuiltin(name);
    if (name !== 'node:ffi' || !module) return module;
    return {...module,dlopen(...args) {
      const library = module.dlopen(...args);
      const wrapRename = name => {
        const rename = library.functions[name];
        if (!rename) return {};
        return {[name](fromFd,from,toFd,to,flags) {
          const paths = [path.join(directories.get(fromFd),from.toString('utf8',0,from.length-1)),
            path.join(directories.get(toFd),to.toString('utf8',0,to.length-1))];
          before?.(...paths);
          const result = rename(fromFd,from,toFd,to,flags);
          if (result === 0) after?.(...paths);
          return result;
        }};
      };
      return {...library,functions:{...library.functions,...wrapRename('renameatx_np'),...wrapRename('renameat2')}};
    }};
  };
}
