import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { UnsafeHookPathError } from './hook-journal.js';
export const hookStateDirectories = ['.agent-hands/hooks', '.agents/agent-hands/hooks'];
export function physicalDirectory(root, directory) {
    const relative = path.relative(root, directory);
    let current = root;
    for (const component of relative.split(path.sep)) {
        current = path.join(current, component);
        const stat = lstatSync(current, { throwIfNoEntry: false });
        if (!stat)
            return false;
        if (!stat.isDirectory() || realpathSync(current) !== current)
            throw new UnsafeHookPathError('Expected a physical hook state directory');
    }
    return true;
}
export function hookStatePaths({ root, stateLocation = 'default' }) {
    if (!path.isAbsolute(root))
        throw new TypeError('Absolute workspace path required');
    if (stateLocation !== 'default' && stateLocation !== 'agents')
        throw new TypeError('Unknown hook state location');
    const base = realpathSync(root);
    const [standalone, agents] = hookStateDirectories.map(directory => path.join(base, directory));
    const local = stateLocation === 'agents' ? agents : standalone;
    const alternate = stateLocation === 'agents' ? standalone : agents;
    const checkLocation = () => {
        physicalDirectory(base, local);
        try {
            if (lstatSync(alternate, { throwIfNoEntry: false }))
                throw new UnsafeHookPathError('Hook state exists at the other location. Migrate it explicitly before use.');
        }
        catch (error) {
            if (error.code !== 'ENOTDIR')
                throw error;
        }
    };
    return { base, local, alternate, checkLocation };
}
export function hookStateScope(local) {
    return { directory: path.join(local, 'transaction'), pointers: [path.join(local, 'pending')] };
}
