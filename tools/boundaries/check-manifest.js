import { ALLOWED, OWN_SCOPE, PACKAGE_PREFIX } from './graph.js';

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly'];
const REGISTRY = 'https://registry.npmjs.org/';

/**
 * @param {string} area "root", "apps" or "packages"
 * @param {string} folder
 * @param {string} name dependency name
 * @param {string} range dependency specifier
 */
function checkDependency(area, folder, name, range) {
  if (!name.startsWith(OWN_SCOPE)) {
    // A registry range has neither ":" nor "/": this refuses git, file, link, URL and alias specifiers.
    return /[:/]/.test(range) ? `${name}: "${range}" is not a registry version` : null;
  }
  if (!/^workspace:[*^~]$/.test(range)) return `${name}: our packages use the workspace protocol only`;
  const target = name.slice(PACKAGE_PREFIX.length);
  if (!name.startsWith(PACKAGE_PREFIX) || !ALLOWED.has(target)) return `${name}: not a package of this workspace`;
  if (area === 'packages' && !ALLOWED.get(folder)?.includes(target)) {
    return `packages/${folder} may not depend on bot-${target}`;
  }
  return null;
}

/** @param {string} folder @param {Record<string, any>} manifest */
function checkPublishable(folder, manifest) {
  const rules = {
    [`name must be ${PACKAGE_PREFIX}${folder}`]: manifest.name === `${PACKAGE_PREFIX}${folder}`,
    'license must be GPL-3.0-only': manifest.license === 'GPL-3.0-only',
    'a files allow list is required': Array.isArray(manifest.files) && manifest.files.length > 0,
    [`publishConfig.registry must be ${REGISTRY}`]: manifest.publishConfig?.registry === REGISTRY,
    'publishConfig.access must be public': manifest.publishConfig?.access === 'public',
  };
  return Object.entries(rules)
    .filter(([, holds]) => !holds)
    .map(([message]) => message);
}

/** @param {string} area @param {string} folder @param {Record<string, any>} manifest */
function checkShape(area, folder, manifest) {
  if (area === 'packages') return checkPublishable(folder, manifest);
  return manifest.private === true ? [] : ['apps and the root are never published: set private'];
}

/**
 * @param {string} area "root", "apps" or "packages"
 * @param {string} folder
 * @param {Record<string, any>} manifest parsed package.json
 * @returns {string[]} problems; empty when the manifest is acceptable
 */
export function checkManifest(area, folder, manifest) {
  const dependencyProblems = DEPENDENCY_FIELDS.flatMap((field) =>
    Object.entries(manifest[field] ?? {}).map(([name, range]) => checkDependency(area, folder, name, String(range))),
  ).filter((problem) => problem !== null);
  const scriptProblems = LIFECYCLE_SCRIPTS.filter((script) => manifest.scripts?.[script] !== undefined).map(
    (script) => `lifecycle script "${script}" is not allowed`,
  );
  return [...dependencyProblems, ...scriptProblems, ...checkShape(area, folder, manifest)];
}
