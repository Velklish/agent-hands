import { descriptor } from './descriptor.js';
import { isDeepStrictEqual } from 'node:util';
import type { HookFormat } from '../../../hooks/format.js';

export const hooks: HookFormat = {
  grouped:false,groupIndices:() => [],
  path: descriptor.hooks.path, empty: () => ({version:1}), accepts: shell => !Object.keys(shell).length,
  slots: (event,eventIndex,list) => list.map((value,callbackIndex) => ({event,shell:{},value,list,location:{eventIndex,groupIndex:null,callbackIndex}})),
  matches: (a,b) => a.command === b.command && isDeepStrictEqual(a.matcher,b.matcher),
  append: (list,e) => { list.push(e.callback); },
  entry: (owner,event,command,matcher) => ({owner,event,shell:{},callback:matcher === undefined ? {command} : {command,matcher}}),
};
