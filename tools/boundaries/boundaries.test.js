import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, test } from 'vitest';

import { checkImport } from './check-import.js';
import { checkManifest } from './check-manifest.js';
import { checkLockfile, checkWorkspaceSettings } from './check-pnpm.js';
import lintConfig from './eslint.config.js';
import boundaries from './plugin.js';

const OWN = '@empirecommunity/bot-';
const MODULE_FILE = 'packages/modules/src/levels/bot.ts';

describe('checkImport', () => {
  test.each([
    ['packages/core/src/index.ts', `${OWN}db`],
    ['packages/core/src/a/b.ts', '../index.js'],
    [MODULE_FILE, './index.js'],
    ['packages/modules/src/levels/bot/handler.ts', '../bot.js'],
    ['packages/modules/src/levels/bot.test.ts', './bot.js'],
    ['apps/bot/src/main.ts', `${OWN}modules/levels/bot`],
    ['apps/web/src/main.ts', `${OWN}modules/levels/web`],
    ['apps/migrate/src/main.ts', `${OWN}modules/levels`],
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
    [MODULE_FILE, 'node:module'],
    ['apps/bot/src/main.ts', 'module'],
    [MODULE_FILE, 'node:vm'],
    [MODULE_FILE, 'vm'],
    [MODULE_FILE, 'node:worker_threads'],
    [MODULE_FILE, 'worker_threads'],
    [MODULE_FILE, 'node:child_process'],
    [MODULE_FILE, 'child_process'],
    ['packages/modules/src/levels/index.ts', './bot.js'],
    ['packages/modules/src/levels/index.ts', './web/page.js'],
    ['packages/modules/src/levels/schema.ts', './bot'],
    [MODULE_FILE, './web.js'],
    ['packages/modules/src/levels/web.ts', './bot.js'],
    ['packages/modules/src/levels/index.ts', './bot.js?x'],
    ['apps/bot/src/main.ts', `${OWN}modules/levels/web`],
    ['apps/web/src/main.ts', `${OWN}modules/levels/bot`],
    ['apps/migrate/src/main.ts', `${OWN}modules/levels/bot`],
  ])('refuses %s importing %s', (file, specifier) => {
    expect(checkImport(file, specifier)).toEqual(expect.any(String));
  });
});

describe('boundaries/imports rule', () => {
  const lint = (/** @type {string} */ code, file = MODULE_FILE) =>
    new Linter({ cwd: '/repo' }).verify(
      code,
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tseslint.parser },
        plugins: { boundaries },
        rules: { 'boundaries/imports': 'error' },
      },
      { filename: `/repo/${file}` },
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
    "const x = require('../economy');",
    'const load = require;',
    "const x = require.resolve('../economy');",
    "const x = module.require('../economy');",
    "const x = globalThis['require']('../economy');",
    'const { require: load } = module;',
    'const x = createRequire(import.meta.url);',
    "const x = process.getBuiltinModule('node:fs');",
    "const x = process['getBuiltinModule']('node:fs');",
    "const x = import.meta.resolve('../economy');",
    'const meta = import.meta;',
  ])('catches %s', (code) => {
    const rules = new Set(lint(code).map((message) => message.ruleId));

    expect([...rules]).toEqual(['boundaries/imports']);
  });

  test.each([
    'const here = new URL(\'./x\', import.meta.url);',
    'const options = { ssl: { require: true } };',
    'const flag = options.require;',
    'interface Options { require(): void }',
  ])('accepts %s', (code) => {
    expect(lint(code)).toEqual([]);
  });

  test('refuses a source file outside a module folder', () => {
    const messages = lint('export const x = 1;', 'packages/modules/src/shared.ts');

    expect(messages.map((message) => message.ruleId)).toEqual(['boundaries/imports']);
  });
});

describe('second lint pass, inline config off', () => {
  const lint = (/** @type {string} */ code) =>
    new Linter({ cwd: '/repo' })
      .verify(code, lintConfig, { filename: `/repo/${MODULE_FILE}`, allowInlineConfig: false })
      .map((message) => message.ruleId);

  test.each([
    ['a directive without a reason', '/* eslint-disable */', ['boundaries/described-disable']],
    ['a rule comment without a reason', '/* eslint no-var: off */', ['boundaries/described-disable']],
    ['a directive with a reason', '// eslint-disable-next-line no-var -- needed by x', []],
  ])('judges %s', (_case, comment, expected) => {
    expect(lint(`${comment}\nexport const x = 1;\n`)).toEqual(expected);
  });

  test('still reports a boundary under a disable comment', () => {
    const code = "/* eslint-disable -- trying to bypass */\nexport * from '../economy/index.js';\n";

    expect(lint(code)).toEqual(['boundaries/imports']);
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
    ['a caret workspace range', { dependencies: { [`${OWN}db`]: 'workspace:^' } }],
    ['a tilde workspace range', { dependencies: { [`${OWN}db`]: 'workspace:~' } }],
    ['a file dependency', { dependencies: { x: 'file:../x' } }],
    ['pnpm settings in the manifest', { pnpm: { overrides: { x: '1.0.0' } } }],
    ['resolutions', { resolutions: { x: '1.0.0' } }],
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

  const root = { private: true, packageManager: `pnpm@11.29.0+sha512.${'a'.repeat(128)}` };

  test('accepts a root that pins pnpm with its hash', () => {
    expect(checkManifest('root', '.', root)).toEqual([]);
  });

  test.each(['pnpm@11.29.0', 'pnpm@11+sha512.abc', undefined])('refuses packageManager %s', (packageManager) => {
    expect(checkManifest('root', '.', { ...root, packageManager })).not.toEqual([]);
  });

  test('refuses an app that could be published', () => {
    expect(checkManifest('apps', 'bot', { name: 'empirebot-bot' })).not.toEqual([]);
  });
});

describe('checkWorkspaceSettings', () => {
  const settings = {
    packages: ['apps/*', 'packages/*'],
    strictDepBuilds: true,
    allowBuilds: {},
    minimumReleaseAge: 1440,
    minimumReleaseAgeStrict: true,
  };

  test('accepts the settings of this repository', () => {
    expect(checkWorkspaceSettings(settings)).toEqual([]);
  });

  test.each([
    ['overrides', { overrides: { x: '1.0.0' } }],
    ['patchedDependencies', { patchedDependencies: { x: 'patches/x.patch' } }],
    ['packageExtensions', { packageExtensions: { x: {} } }],
    ['a pnpmfile', { pnpmfile: 'hooks.cjs' }],
    ['a linked path', { allowBuilds: { 'x@link:../x': true } }],
    ['another workspace folder', { packages: ['apps/*', 'packages/*', '../x'] }],
    ['a waived release age', { minimumReleaseAge: 0 }],
    ['no release age', { minimumReleaseAge: undefined }],
    ['a lenient release age', { minimumReleaseAgeStrict: false }],
    ['build scripts allowed', { strictDepBuilds: false }],
  ])('refuses %s', (_case, change) => {
    expect(checkWorkspaceSettings({ ...settings, ...change })).not.toEqual([]);
  });
});

describe('checkLockfile', () => {
  const registry = { resolution: { integrity: 'sha512-x' } };
  const importer = (/** @type {string} */ name, /** @type {string} */ specifier, /** @type {string} */ version) => ({
    importers: { 'apps/bot': { dependencies: { [name]: { specifier, version } } } },
  });

  test('accepts registry packages and workspace links', () => {
    const lock = {
      ...importer(`${OWN}db`, 'workspace:*', 'link:../../packages/db'),
      packages: { 'x@1.0.0': registry },
    };

    expect(checkLockfile(lock)).toEqual([]);
  });

  test.each([
    ['overrides', { overrides: { x: '1.0.0' } }],
    ['patched dependencies', { patchedDependencies: { x: 'hash' } }],
    ['a pnpmfile checksum', { pnpmfileChecksum: 'hash' }],
    ['a tarball resolution', { packages: { x: { resolution: { integrity: 'sha512-x', tarball: 'https://x' } } } }],
    ['a directory resolution', { packages: { x: { resolution: { type: 'directory', directory: '../x' } } } }],
    ['a linked package', importer('x', '1.0.0', 'link:../x')],
    ['a link to another folder', importer(`${OWN}db`, 'workspace:*', 'link:../../../db')],
    ['a file specifier', importer('x', 'file:../x', 'file:../x')],
    ['a local snapshot', { snapshots: { 'x@file:../x': {} } }],
  ])('refuses %s', (_case, lock) => {
    expect(checkLockfile(lock)).not.toEqual([]);
  });
});
