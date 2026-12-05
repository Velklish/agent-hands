import { descriptor } from './descriptor.js';
import { grouped } from '../../../hooks/grouped.js';
import { preferences, preferencePath } from './preferences.js';
import { plugin, registrationFiles, registrationPath, inspectProjectRegistration, verifyRegistrationReceipt } from './plugin.js';
export const hooks = { ...grouped, path: descriptor.hooks.path, preferences, preferencePath, plugin, registrationFiles, registrationPath, inspectProjectRegistration, verifyRegistrationReceipt };
