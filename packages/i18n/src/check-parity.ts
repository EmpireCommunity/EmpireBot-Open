/** CLI: node check-parity.js <catalog tree>... where a tree holds one folder of JSON files per locale. */
import { readCatalogs } from './catalog.js';
import { findParityProblems } from './parity.js';

const trees = process.argv.slice(2);
if (trees.length === 0) throw new Error('usage: check-parity <catalog tree>...');

const problems = trees.flatMap((tree) => findParityProblems(readCatalogs([tree])).map((problem) => `${tree}: ${problem}`));

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`i18n: key parity holds in ${trees.length} catalog tree(s)`);
}
