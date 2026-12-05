import { descriptor } from './descriptor.js';
import { grouped } from '../../../hooks/grouped.js';
export const hooks = { ...grouped, acceptsLegacyJson: true, path: descriptor.hooks.path };
