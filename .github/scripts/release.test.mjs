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

test('refuses a tarball without LICENSE', () => {
  const without = entries.filter((entry) => entry.path !== 'package/LICENSE');
  assert.deepEqual(checkTarball(manifest, without), [`${manifest.name}: LICENSE is missing`]);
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
    { license: 'MIT' },
    { publishConfig: { ...manifest.publishConfig, tag: 'latest' } },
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

const readOnly = 'permissions:\n  contents: read\n';
const job = (permissions) => `${readOnly}jobs:\n  a:\n    ${permissions}\n`;

test('accepts read permissions, and id-token write in publish.yml only', () => {
  const pinned = `${readOnly}steps:\n  - uses: actions/checkout@${'a'.repeat(40)} # v1\n`;
  assert.deepEqual(checkWorkflow('ci.yml', pinned), []);
  assert.deepEqual(checkWorkflow('publish.yml', job('permissions:\n      id-token: write')), []);
});

test('refuses any other write, unreadable or missing permissions, and unsafe triggers or actions', () => {
  const scopes = ['id-token', 'packages', 'contents', 'actions', 'pull-requests', 'attestations', 'deployments'];
  const bad = [
    ...scopes.map((scope) => job(`permissions:\n      ${scope}: write`)),
    job('permissions: write-all'),
    job('permissions: { contents: write }'),
    job('"permissions":\n      contents: write'),
    job("permissions:\n      contents: 'write'"),
    job('permissions: *shared'),
    'on: push\n',
    `${readOnly}on: pull_request_target\n`,
    `${readOnly}steps:\n  - uses: actions/checkout@v7\n`,
  ];
  for (const text of bad) {
    assert.equal(checkWorkflow('ci.yml', text).length, 1, text);
  }
  assert.equal(checkWorkflow('publish.yml', job('permissions:\n      contents: write')).length, 1);
});
