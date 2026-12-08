// CLI: checks every package.json of the workspace. Run from the repository root.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { checkManifest } from './check-manifest.js';

/** @param {string} area */
const foldersOf = (area) =>
  readdirSync(area, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`${area}/${entry.name}/package.json`))
    .map((entry) => ({ area, folder: entry.name, file: `${area}/${entry.name}/package.json` }));

const manifests = [{ area: 'root', folder: '.', file: 'package.json' }, ...foldersOf('apps'), ...foldersOf('packages')];
const problems = manifests.flatMap(({ area, folder, file }) =>
  checkManifest(area, folder, JSON.parse(readFileSync(file, 'utf8'))).map((problem) => `${file}: ${problem}`),
);

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`manifests: ${manifests.length} package.json files follow the dependency rules`);
}
