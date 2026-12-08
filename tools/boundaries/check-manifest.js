import { ALLOWED, OWN_SCOPE, PACKAGE_PREFIX } from './graph.js';

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly'];
const REGISTRY = 'https://registry.npmjs.org/';
// corepack checks the hash of the pnpm it downloads only when the pin carries it.
const PINNED_PNPM = /^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/;
// Fields that rewrite what gets installed.
const REWRITE_FIELDS = ['pnpm', 'resolutions', 'overrides', 'patchedDependencies', 'packageExtensions'];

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
  if (range !== 'workspace:*') return `${name}: our packages are referenced with "workspace:*" only`;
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
  const problems = manifest.private === true ? [] : ['apps and the root are never published: set private'];
  if (area !== 'root' || PINNED_PNPM.test(manifest.packageManager ?? '')) return problems;
  return [...problems, 'packageManager must pin pnpm with its +sha512 hash'];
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
  const rewriteProblems = REWRITE_FIELDS.filter((field) => manifest[field] !== undefined).map(
    (field) => `"${field}" is not allowed: it rewrites what gets installed`,
  );
  return [...dependencyProblems, ...scriptProblems, ...rewriteProblems, ...checkShape(area, folder, manifest)];
}
