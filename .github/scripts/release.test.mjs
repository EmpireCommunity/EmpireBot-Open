import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkTag, checkTarball, checkWorkflow, main } from './release.mjs';

const manifest = {
  name: '@empirecommunity/bot-core',
  version: '0.1.0',
  license: 'GPL-3.0-only',
  repository: { type: 'git', url: 'git+https://github.com/EmpireCommunity/EmpireBot-Open.git' },
  publishConfig: { registry: 'https://registry.npmjs.org/', access: 'public' },
};
const file = (path, type = '-') => ({ type, path: `package/${path}` });
const entries = [file('package.json'), file('LICENSE'), file('dist/index.js')];

test('accepts a clean tarball', () => {
  assert.deepEqual(checkTarball(manifest, entries), []);
});

test('refuses extra files, links and traversal', () => {
  for (const bad of [file('.env'), file('src/index.ts'), file('dist/x', 'l'), file('dist/../.npmrc')]) {
    assert.equal(checkTarball(manifest, [...entries, bad]).length, 1, bad.path);
  }
});

test('refuses unsafe manifests', () => {
  const bad = [
    { scripts: { postinstall: 'node x.js' } },
    { publishConfig: { ...manifest.publishConfig, registry: 'https://example.com/' } },
    { repository: { url: 'git+https://github.com/someone/fork.git' } },
    { dependencies: { a: 'workspace:*' } },
    { dependencies: { a: 'github:someone/a' } },
    { dependencies: { a: 'someone/a' } },
    { name: 'bot-core' },
  ];
  for (const change of bad) {
    assert.notDeepEqual(checkTarball({ ...manifest, ...change }, entries), [], JSON.stringify(change));
  }
});

test('refuses a wrong tag and a version mismatch', () => {
  assert.deepEqual(checkTag('v0.1.0', [manifest]), []);
  assert.equal(checkTag('v1', [manifest]).length, 1);
  assert.equal(checkTag('v0.2.0', [manifest]).length, 1);
  assert.equal(checkTag('v0.1.0', []).length, 1);
});

test('refuses a tag whose commit is not on main', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  mkdirSync(join(root, 'packages', 'core'), { recursive: true });
  writeFileSync(join(root, 'packages', 'core', 'package.json'), JSON.stringify(manifest));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.deepEqual(main(root, ['guard', 'v0.1.0']), []);
  git('commit', '-qm', 'two', '--allow-empty');
  assert.deepEqual(main(root, ['guard', 'v0.1.0']), ['the commit of v0.1.0 is not on main']);
});

test('only publish.yml may ask for publish rights; actions are pinned', () => {
  const sha = 'a'.repeat(40);
  const ok = `permissions:\n  contents: read\nsteps:\n  - uses: actions/checkout@${sha} # v1\n`;
  assert.deepEqual(checkWorkflow('ci.yml', ok), []);
  assert.deepEqual(checkWorkflow('publish.yml', 'permissions:\n  id-token: write\n'), []);
  for (const bad of [
    'permissions:\n  id-token: write\n',
    'permissions: { packages: write }\n',
    'permissions: write-all\n',
    'on: pull_request_target\n',
    '  - uses: actions/checkout@v7\n',
  ]) {
    assert.equal(checkWorkflow('ci.yml', bad).length, 1, bad);
  }
});
