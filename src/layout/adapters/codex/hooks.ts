import { grouped } from '../../../hooks/grouped.js';
export const hooks = { ...grouped, acceptsLegacyJson: true as const, path: '.codex/hooks.json' };
