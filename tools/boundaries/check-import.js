import path from 'node:path';

import { ALLOWED, MODULE_PART, OWN_SCOPE, PACKAGE_PREFIX } from './graph.js';

// Builtins that load or run code by a path, name or string the rules below never see.
const LOADER_BUILTINS = new Set(
  ['module', 'vm', 'worker_threads', 'child_process'].flatMap((name) => [name, `node:${name}`]),
);

/**
 * "bot" or "web" for a path inside a module that belongs to that part, "shared" for the manifest and the rest.
 * @param {string} pathInModule
 */
function partOf(pathInModule) {
  const [first = ''] = pathInModule.split('/');
  const name = first.replace(/(\.test)?(\.d)?\.[cm]?[jt]sx?$/, '');
  return name === 'bot' || name === 'web' ? name : 'shared';
}

/** @param {string} file @returns {string | null} why this source file may not exist there, or null */
export function checkFile(file) {
  if (!/^packages\/modules\/src\/[^/]+$/.test(file)) return null;
  return 'source files of bot-modules go inside a module folder: packages/modules/src/<id>/';
}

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
  return { area, folder, isInModule, home: home.join('/') };
}

/**
 * @param {{ area: string, folder: string }} owner
 * @param {string} specifier an import of our own npm scope
 */
function checkOwnPackage(owner, specifier) {
  if (!specifier.startsWith(PACKAGE_PREFIX)) return `"${specifier}" is not a package of this workspace`;
  const [target = '', ...subpath] = specifier.slice(PACKAGE_PREFIX.length).split('/');
  if (!ALLOWED.has(target)) return `"${specifier}" is not a package of this workspace`;
  if (owner.area === 'packages') {
    if (owner.folder === 'modules' && target === 'modules') {
      return 'a module never imports another module: move shared code to bot-domain';
    }
    if (target === owner.folder) return null;
    if (!ALLOWED.get(owner.folder)?.includes(target)) {
      return `packages/${owner.folder} may not depend on bot-${target}`;
    }
  }
  return target === 'modules' ? checkModuleSubpath(`${owner.area}/${owner.folder}`, subpath) : null;
}

/**
 * @param {string} host "apps/<name>" or "packages/<name>"
 * @param {string[]} subpath what follows bot-modules in the specifier
 */
function checkModuleSubpath(host, subpath) {
  const part = MODULE_PART.get(host);
  const [id, requested, ...rest] = subpath;
  if (id !== undefined && rest.length === 0 && (requested === undefined || requested === part)) return null;
  return `${host} may use only the manifest${part ? ` and the "${part}" part` : ''} of a module`;
}

/**
 * Inside a module, the manifest and shared files stay free of host code, and the two parts stay apart.
 * @param {string} home the module folder
 * @param {string} file
 * @param {string} resolved imported path, inside home
 */
function checkModulePart(home, file, resolved) {
  const from = partOf(file.slice(home.length + 1));
  const to = partOf(resolved.slice(home.length + 1));
  if (to === 'shared' || to === from) return null;
  if (from === 'shared') return 'the manifest and shared files import neither the bot nor the web part';
  return `the ${from} part does not import the ${to} part`;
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
  if (LOADER_BUILTINS.has(specifier)) return `"${specifier}" loads code the boundaries cannot see`;
  if (specifier.startsWith('#')) return 'package "imports" aliases are not used here: they can hide a boundary';
  if (specifier.startsWith('.')) {
    // Node decodes "%2e%2e" to ".." and node_modules holds other packages: neither is a path inside this one.
    if (/[%\\?#]|(^|\/)node_modules(\/|$)/.test(specifier)) {
      return 'relative import with an escape, a query or node_modules';
    }
    const resolved = path.posix.join(path.posix.dirname(file), specifier);
    if (resolved !== owner.home && !resolved.startsWith(`${owner.home}/`)) {
      return `relative import leaves ${owner.home}`;
    }
    return owner.isInModule ? checkModulePart(owner.home, file, resolved) : null;
  }
  if (specifier.startsWith('/') || specifier.startsWith('file:')) return 'imports by absolute path are not allowed';
  if (specifier.startsWith('empirebot-')) return 'apps are entry points: nothing imports them';
  if (specifier.startsWith(OWN_SCOPE)) return checkOwnPackage(owner, specifier);
  return null;
}
