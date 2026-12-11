import path from 'node:path';

import { PACKAGE_PREFIX } from './graph.js';

// Any other setting needs a reviewed change here: pnpm has many that weaken the install.
const SETTINGS = ['packages', 'strictDepBuilds', 'allowBuilds', 'minimumReleaseAge', 'minimumReleaseAgeStrict'];
const WORKSPACE_GLOBS = ['apps/*', 'packages/*'];
const MINIMUM_RELEASE_AGE_MINUTES = 1440;
const LOCK_REWRITES = ['overrides', 'patchedDependencies', 'packageExtensionsChecksum', 'pnpmfileChecksum'];
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const LOCAL_SPECIFIER = /(link|file):/;

/** @param {Record<string, any>} settings parsed pnpm-workspace.yaml @returns {string[]} */
export function checkWorkspaceSettings(settings) {
  const rules = {
    [`packages must be ${WORKSPACE_GLOBS.join(' and ')}`]:
      JSON.stringify(settings.packages) === JSON.stringify(WORKSPACE_GLOBS),
    'strictDepBuilds must be true': settings.strictDepBuilds === true,
    [`minimumReleaseAge must be at least ${MINIMUM_RELEASE_AGE_MINUTES}`]:
      settings.minimumReleaseAge >= MINIMUM_RELEASE_AGE_MINUTES,
    'minimumReleaseAgeStrict must be true': settings.minimumReleaseAgeStrict === true,
    'link: and file: are not allowed': !LOCAL_SPECIFIER.test(JSON.stringify(settings)),
  };
  const unknown = Object.keys(settings).filter((key) => !SETTINGS.includes(key));
  return [
    ...unknown.map((key) => `setting "${key}" is not allowed`),
    ...Object.entries(rules)
      .filter(([, holds]) => !holds)
      .map(([message]) => message),
  ];
}

/**
 * A "link:" in the lockfile is legitimate only as the workspace package it names.
 * @param {string} importer folder of the project @param {string} name
 * @param {{ specifier?: string, version?: string }} entry
 */
function isRegistryOrWorkspace(importer, name, { specifier = '', version = '' }) {
  if (specifier === 'workspace:*' && name.startsWith(PACKAGE_PREFIX) && version.startsWith('link:')) {
    return path.posix.join(importer, version.slice('link:'.length)) === `packages/${name.slice(PACKAGE_PREFIX.length)}`;
  }
  return !/[:/]/.test(specifier) && !LOCAL_SPECIFIER.test(version) && !/^(git|https?)[+:]/.test(version);
}

/** @param {Record<string, any>} lock one document of pnpm-lock.yaml @returns {string[]} */
export function checkLockfile(lock) {
  const rewrites = LOCK_REWRITES.filter((key) => lock[key] !== undefined).map((key) => `"${key}" is not allowed`);
  const sources = Object.entries(lock.packages ?? {})
    .filter(([, entry]) => Object.keys(entry?.resolution ?? {}).join() !== 'integrity')
    .map(([key]) => `${key}: not resolved from the registry by integrity alone`);
  const importers = Object.entries(lock.importers ?? {}).flatMap(([importer, groups]) =>
    DEPENDENCY_FIELDS.flatMap((field) => Object.entries(groups?.[field] ?? {}))
      .filter(([name, entry]) => !isRegistryOrWorkspace(importer, name, /** @type {any} */ (entry)))
      .map(([name]) => `${importer}: ${name} does not come from the registry or the workspace`),
  );
  const snapshots = LOCAL_SPECIFIER.test(JSON.stringify(lock.snapshots ?? {}))
    ? ['snapshots refer to a local path']
    : [];
  return [...rewrites, ...sources, ...importers, ...snapshots];
}
