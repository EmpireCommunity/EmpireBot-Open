// Release and workflow checks used by ci.yml and publish.yml. Node built-ins only.
//   node release.mjs policy        publish rights and action pins of every workflow
//   node release.mjs guard <tag>   tag format, tag commit on main, tag equal to every package version
//   node release.mjs pack <dir>    pnpm pack every publishable package and check its contents
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SCOPE = '@empirecommunity/';
const REGISTRY = 'https://registry.npmjs.org/';
const REPOSITORY_URL = 'git+https://github.com/EmpireCommunity/EmpireBot-Open.git';
const PUBLISH_WORKFLOW = 'publish.yml';
const ALLOWED_FILES = ['package.json', 'LICENSE', 'README.md', 'CHANGELOG.md'];
const ALLOWED_FOLDERS = ['dist/', 'migrations/', 'locales/'];
// Run by npm or pnpm on install or on pack: none is allowed in a published package.
const FORBIDDEN_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack'];
const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const PERMISSIONS_KEY = /(^|[\s{,])["']?permissions["']?\s*:/;
const TAG_PATTERN = /^v(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/;

/** Scopes of the permissions block that starts at `lines[index]`, or null when it cannot be read. */
function readPermissions(lines, index) {
  const [, indent, value] = lines[index].match(/^(\s*)permissions:(.*)$/) ?? [];
  if (value === undefined) return null;
  const inline = value.replace(/\s#.*$/, '').trim();
  if (inline === '{}' || inline === 'read-all') return [];
  if (inline !== '') return null;
  const scopes = [];
  for (const line of lines.slice(index + 1)) {
    if (line.trim() === '') continue;
    if (line.search(/\S/) <= indent.length) break;
    const entry = line.match(/^\s+([a-z-]+):\s*(read|write|none)\s*(#.*)?$/);
    if (!entry) return null;
    scopes.push({ scope: entry[1], access: entry[2] });
  }
  return scopes.length > 0 ? scopes : null;
}

/** Allow list: every scope is read or none; the only write is id-token in the publish workflow. */
function checkPermissions(fileName, lines) {
  const errors = [];
  if (!lines.some((line) => line.startsWith('permissions:'))) {
    errors.push(`${fileName}: top-level permissions are missing`);
  }
  lines.forEach((line, index) => {
    if (!PERMISSIONS_KEY.test(line)) return;
    const scopes = readPermissions(lines, index);
    if (!scopes) {
      errors.push(`${fileName}: write permissions as a block, one "scope: read" per line`);
      return;
    }
    for (const { scope, access } of scopes) {
      if (access !== 'write' || (fileName === PUBLISH_WORKFLOW && scope === 'id-token')) continue;
      errors.push(`${fileName}: ${scope}: write is not allowed`);
    }
  });
  return errors;
}

export function checkWorkflow(fileName, text) {
  const lines = text.split('\n').filter((line) => !line.trim().startsWith('#'));
  const errors = checkPermissions(fileName, lines);
  if (lines.some((line) => /pull_request_target/.test(line))) {
    errors.push(`${fileName}: pull_request_target is not allowed`);
  }
  for (const line of lines) {
    const uses = line.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/)?.[1];
    if (!uses || uses.startsWith('./')) continue;
    if (!/@[0-9a-f]{40}$/.test(uses)) errors.push(`${fileName}: ${uses} is not pinned by commit SHA`);
  }
  return errors;
}

export function checkTag(tag, manifests) {
  const version = tag.match(TAG_PATTERN)?.[1];
  if (!version) return [`tag ${tag} is not vMAJOR.MINOR.PATCH`];
  if (manifests.length === 0) return ['no publishable package'];
  return manifests
    .filter((manifest) => manifest.version !== version)
    .map((manifest) => `${manifest.name} is ${manifest.version}, tag is ${tag}`);
}

/** `entries` are tar paths with their type: '-' file, 'd' folder, anything else is a link or device. */
export function checkTarball(manifest, entries) {
  const errors = [];
  const fail = (message) => errors.push(`${manifest.name}: ${message}`);
  for (const { type, path } of entries) {
    if (type === 'd') continue;
    const relative = path.replace(/^package\//, '');
    const allowed =
      type === '-' &&
      path.startsWith('package/') &&
      !relative.split('/').includes('..') &&
      (ALLOWED_FILES.includes(relative) || ALLOWED_FOLDERS.some((folder) => relative.startsWith(folder)));
    if (!allowed) fail(`file outside the allow list: ${path}`);
  }
  if (!entries.some((entry) => entry.path === 'package/LICENSE')) fail('LICENSE is missing');
  if (!manifest.name?.startsWith(SCOPE)) fail(`name is outside ${SCOPE}`);
  if (manifest.license !== 'GPL-3.0-only') fail('license is not GPL-3.0-only');
  if (manifest.publishConfig?.registry !== REGISTRY || manifest.publishConfig?.access !== 'public') {
    fail(`publishConfig must be registry ${REGISTRY} and access public`);
  }
  if (Object.keys(manifest.publishConfig ?? {}).some((key) => !['registry', 'access'].includes(key))) {
    fail('publishConfig has other keys');
  }
  // Provenance is refused by npm unless this matches the repository exactly.
  if (manifest.repository?.url !== REPOSITORY_URL) fail(`repository.url must be ${REPOSITORY_URL}`);
  for (const script of FORBIDDEN_SCRIPTS) {
    if (manifest.scripts?.[script] !== undefined) fail(`script ${script} is not allowed`);
  }
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (/^(workspace|catalog|file|link|git|https?|npm|github):|^git\+|\//.test(range)) {
        fail(`${field}.${name} has a specifier that cannot be published: ${range}`);
      }
    }
  }
  return errors;
}

function publishablePackages(root) {
  const folder = join(root, 'packages');
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .map((name) => join(folder, name))
    .filter((dir) => existsSync(join(dir, 'package.json')))
    .map((dir) => ({ dir, manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }))
    .filter(({ manifest }) => manifest.private !== true);
}

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });

function readTarball(file) {
  const types = run('tar', ['-tvzf', file]).split('\n').filter(Boolean).map((line) => line[0]);
  const paths = run('tar', ['-tzf', file]).split('\n').filter(Boolean);
  const manifest = JSON.parse(run('tar', ['-xzOf', file, 'package/package.json']));
  return { manifest, entries: paths.map((path, index) => ({ type: types[index], path })) };
}

function pack(root, destination) {
  const packages = publishablePackages(root);
  if (packages.length === 0) return ['no publishable package'];
  mkdirSync(destination, { recursive: true });
  const errors = [];
  for (const { dir, manifest } of packages) {
    const scripts = FORBIDDEN_SCRIPTS.filter((script) => manifest.scripts?.[script] !== undefined);
    if (scripts.length > 0) {
      errors.push(`${manifest.name}: script ${scripts.join(', ')} is not allowed`);
      continue;
    }
    run('pnpm', ['pack', '--pack-destination', destination], { cwd: dir, stdio: 'inherit' });
  }
  const tarballs = readdirSync(destination).filter((name) => name.endsWith('.tgz'));
  if (tarballs.length !== packages.length) errors.push('number of tarballs differs from number of packages');
  for (const name of tarballs) {
    const { manifest, entries } = readTarball(join(destination, name));
    errors.push(...checkTarball(manifest, entries));
  }
  return errors;
}

function guard(root, tag) {
  try {
    run('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { cwd: root, stdio: 'pipe' });
  } catch {
    return [`the commit of ${tag} is not on main`];
  }
  return checkTag(tag, publishablePackages(root).map(({ manifest }) => manifest));
}

function policy(root) {
  const folder = join(root, '.github', 'workflows');
  return readdirSync(folder)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => checkWorkflow(name, readFileSync(join(folder, name), 'utf8')));
}

export function main(root, [command, argument]) {
  if (command === 'policy') return policy(root);
  if (command === 'guard' && argument) return guard(root, argument);
  if (command === 'pack' && argument) return pack(root, resolve(argument));
  return ['usage: release.mjs policy | guard <tag> | pack <dir>'];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const errors = main(process.cwd(), process.argv.slice(2));
  for (const error of errors) console.error(error);
  process.exitCode = errors.length > 0 ? 1 : 0;
}
