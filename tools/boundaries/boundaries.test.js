import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, test } from 'vitest';

import { checkImport } from './check-import.js';
import { checkManifest } from './check-manifest.js';
import boundaries from './plugin.js';

const OWN = '@empirecommunity/bot-';
const MODULE_FILE = 'packages/modules/src/levels/bot.ts';

describe('checkImport', () => {
  test.each([
    ['packages/core/src/index.ts', `${OWN}db`],
    ['packages/core/src/a/b.ts', '../index.js'],
    [MODULE_FILE, './index.js'],
    [MODULE_FILE, `${OWN}domain`],
    ['packages/gateway/src/index.ts', `${OWN}modules/levels/bot`],
    ['packages/web/src/index.ts', `${OWN}modules/levels`],
    ['apps/bot/src/main.ts', `${OWN}gateway`],
    ['packages/db/src/index.ts', 'node:fs'],
  ])('allows %s to import %s', (file, specifier) => {
    expect(checkImport(file, specifier)).toBeNull();
  });

  test.each([
    [MODULE_FILE, '../economy/index.js'],
    [MODULE_FILE, '../shared.js'],
    [MODULE_FILE, `${OWN}modules/economy`],
    [MODULE_FILE, `${OWN}gateway`],
    ['packages/contracts/src/index.ts', `${OWN}db`],
    ['packages/panel/src/index.ts', `${OWN}core`],
    ['packages/core/src/index.ts', '../../db/src/index.js'],
    ['packages/gateway/src/index.ts', `${OWN}modules/levels/web`],
    ['packages/web/src/index.ts', `${OWN}modules/levels/bot`],
    ['apps/bot/src/main.ts', '../../web/src/main.js'],
    ['apps/bot/src/main.ts', 'empirebot-web'],
    ['apps/bot/src/main.ts', '@empirecommunity/unknown'],
    ['packages/db/src/index.ts', '/etc/hosts'],
    ['packages/unlisted/src/index.ts', 'node:fs'],
    [MODULE_FILE, '#economy'],
    [MODULE_FILE, './%2e%2e/economy/index.js'],
    ['packages/core/src/index.ts', '../node_modules/x/index.js'],
  ])('refuses %s importing %s', (file, specifier) => {
    expect(checkImport(file, specifier)).toEqual(expect.any(String));
  });
});

describe('boundaries/imports rule', () => {
  const lint = (/** @type {string} */ code) =>
    new Linter({ cwd: '/repo' }).verify(
      code,
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tseslint.parser },
        plugins: { boundaries },
        rules: { 'boundaries/imports': 'error' },
      },
      { filename: `/repo/${MODULE_FILE}` },
    );

  test.each([
    "import x from '../economy/index.js';",
    "export * from '../economy/index.js';",
    "export { x } from '../economy/index.js';",
    "const x = await import('../economy/index.js');",
    'const x = await import(`../economy/index.js`);',
    "type X = import('../economy/index.js').Y;",
    "import x = require('../economy/index.js');",
    'const x = await import(name);',
  ])('catches %s', (code) => {
    expect(lint(code).map((message) => message.ruleId)).toEqual(['boundaries/imports']);
  });
});

describe('checkManifest', () => {
  const publishable = {
    name: `${OWN}core`,
    license: 'GPL-3.0-only',
    files: ['dist'],
    publishConfig: { registry: 'https://registry.npmjs.org/', access: 'public' },
  };

  test('accepts a publishable package with allowed dependencies', () => {
    const manifest = { ...publishable, dependencies: { [`${OWN}db`]: 'workspace:*', zod: '^4.0.0' } };

    expect(checkManifest('packages', 'core', manifest)).toEqual([]);
  });

  test.each([
    ['a registry version of our package', { dependencies: { [`${OWN}db`]: '0.0.0' } }],
    ['a workspace path', { dependencies: { [`${OWN}db`]: 'workspace:../db' } }],
    ['an edge outside the graph', { dependencies: { [`${OWN}gateway`]: 'workspace:*' } }],
    ['a git dependency', { devDependencies: { x: 'git+https://example.com/x.git' } }],
    ['a repository shorthand', { dependencies: { x: 'someone/x' } }],
    ['a linked dependency', { optionalDependencies: { x: 'link:../x' } }],
    ['an aliased peer', { peerDependencies: { x: 'npm:y@1.0.0' } }],
    ['an install script', { scripts: { postinstall: 'node x.js' } }],
    ['another registry', { publishConfig: { registry: 'https://example.com/', access: 'public' } }],
  ])('refuses %s', (_case, change) => {
    expect(checkManifest('packages', 'core', { ...publishable, ...change })).not.toEqual([]);
  });

  test('refuses an app that could be published', () => {
    expect(checkManifest('apps', 'bot', { name: 'empirebot-bot' })).not.toEqual([]);
  });
});
