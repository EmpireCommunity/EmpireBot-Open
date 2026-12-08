import path from 'node:path';

import { ALLOWED, MODULE_PART, OWN_SCOPE, PACKAGE_PREFIX } from './graph.js';

/**
 * The directory an import of this file may not leave by relative path: its package or app,
 * and inside bot-modules its own module folder.
 * @param {string[]} segments path of the file, relative to the repository root
 */
function ownerOf(segments) {
  const [area, folder, source, moduleId] = segments;
  if ((area !== 'apps' && area !== 'packages') || folder === undefined) return null;
  const isInModule = area === 'packages' && folder === 'modules' && source === 'src' && segments.length > 4;
  const home = isInModule ? [area, folder, source, moduleId] : [area, folder];
  return { area, folder, home: home.join('/') };
}

/**
 * @param {{ area: string, folder: string }} owner
 * @param {string} specifier an import of our own npm scope
 */
function checkOwnPackage(owner, specifier) {
  if (!specifier.startsWith(PACKAGE_PREFIX)) return `"${specifier}" is not a package of this workspace`;
  const [target = '', ...subpath] = specifier.slice(PACKAGE_PREFIX.length).split('/');
  if (!ALLOWED.has(target)) return `"${specifier}" is not a package of this workspace`;
  if (owner.area === 'apps') return null;
  if (owner.folder === 'modules' && target === 'modules') {
    return 'a module never imports another module: move shared code to bot-domain';
  }
  if (target === owner.folder) return null;
  if (!ALLOWED.get(owner.folder)?.includes(target)) {
    return `packages/${owner.folder} may not depend on bot-${target}`;
  }
  const part = MODULE_PART.get(owner.folder);
  if (target === 'modules' && (subpath.length === 0 || subpath.length > 2 || (subpath[1] ?? part) !== part)) {
    return `packages/${owner.folder} may use only the manifest and the "${part}" part of a module`;
  }
  return null;
}

/**
 * @param {string} file importing file, relative to the repository root, with "/" separators
 * @param {string} specifier what it imports
 * @returns {string | null} why the import is refused, or null
 */
export function checkImport(file, specifier) {
  const owner = ownerOf(file.split('/'));
  if (owner === null) return null;
  if (owner.area === 'packages' && !ALLOWED.has(owner.folder)) {
    return `packages/${owner.folder} is not in the dependency graph (tools/boundaries/graph.js)`;
  }
  if (specifier.startsWith('#')) return 'package "imports" aliases are not used here: they can hide a boundary';
  if (specifier.startsWith('.')) {
    // Node decodes "%2e%2e" to ".." and node_modules holds other packages: neither is a path inside this one.
    if (/[%\\]|(^|\/)node_modules(\/|$)/.test(specifier)) return 'relative import with an escape or node_modules';
    const resolved = path.posix.join(path.posix.dirname(file), specifier);
    if (resolved === owner.home || resolved.startsWith(`${owner.home}/`)) return null;
    return `relative import leaves ${owner.home}`;
  }
  if (specifier.startsWith('/') || specifier.startsWith('file:')) return 'imports by absolute path are not allowed';
  if (specifier.startsWith('empirebot-')) return 'apps are entry points: nothing imports them';
  if (specifier.startsWith(OWN_SCOPE)) return checkOwnPackage(owner, specifier);
  return null;
}
