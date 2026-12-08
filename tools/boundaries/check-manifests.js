// CLI: checks every package.json of the workspace, the pnpm settings and the lockfile. Run from the repository root.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { parseAllDocuments } from 'yaml';

import { checkManifest } from './check-manifest.js';
import { checkLockfile, checkWorkspaceSettings } from './check-pnpm.js';

/** @param {string} area */
const foldersOf = (area) =>
  readdirSync(area, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`${area}/${entry.name}/package.json`))
    .map((entry) => ({ area, folder: entry.name, file: `${area}/${entry.name}/package.json` }));

const manifests = [{ area: 'root', folder: '.', file: 'package.json' }, ...foldersOf('apps'), ...foldersOf('packages')];
/** @param {string} file @param {(document: any) => string[]} check */
const checkYaml = (file, check) =>
  parseAllDocuments(readFileSync(file, 'utf8'))
    .flatMap((document) =>
      document.errors.length > 0 ? document.errors.map((error) => error.message) : check(document.toJS() ?? {}),
    )
    .map((problem) => `${file}: ${problem}`);

// A pnpmfile runs on install, even with --ignore-scripts.
const pnpmfiles = ['.', ...manifests.slice(1).map(({ area, folder }) => `${area}/${folder}`)].flatMap((directory) =>
  readdirSync(directory)
    .filter((name) => /^\.?pnpmfile\./.test(name))
    .map((name) => `${directory}/${name}: pnpmfiles are not allowed`),
);

const problems = [
  ...manifests.flatMap(({ area, folder, file }) =>
    checkManifest(area, folder, JSON.parse(readFileSync(file, 'utf8'))).map((problem) => `${file}: ${problem}`),
  ),
  ...checkYaml('pnpm-workspace.yaml', checkWorkspaceSettings),
  ...checkYaml('pnpm-lock.yaml', checkLockfile),
  ...pnpmfiles,
];

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`manifests: ${manifests.length} package.json files, pnpm settings and lockfile follow the rules`);
}
