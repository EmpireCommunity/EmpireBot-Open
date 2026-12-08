import { readFileSync, statSync } from 'node:fs';

import { Secret } from '../secret.js';
import type { ConfigProblem } from './error.js';

export type Environment = Readonly<Record<string, string | undefined>>;

export type SecretResult = { readonly secret: Secret } | { readonly problem: ConfigProblem };

// Far above any token or key: refuses a wrong path before it is read into memory.
const MAX_SECRET_FILE_BYTES = 8 * 1024;
// A secret is one line of text.
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/** An empty variable counts as not set. */
export function isSet(env: Environment, key: string): boolean {
  return (env[key] ?? '') !== '';
}

function wrap(key: string, raw: string): SecretResult {
  const value = raw.trim();
  if (value === '') return { problem: { key, reason: 'is empty' } };
  if (CONTROL_CHARACTER.test(value)) return { problem: { key, reason: 'must hold a single line' } };
  return { secret: new Secret(value) };
}

// The path and the operating system message stay out: both are configuration values.
function fromFile(key: string, path: string): SecretResult {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return { problem: { key, reason: 'is not a regular file' } };
    if (stats.size > MAX_SECRET_FILE_BYTES) return { problem: { key, reason: 'file is too large' } };
    return wrap(key, readFileSync(path, 'utf8'));
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
    return { problem: { key, reason: `file cannot be read (${code})` } };
  }
}

/** Reads a required secret from NAME_FILE or from NAME, never both (docs/contracts/runtime.md). */
export function readSecret(env: Environment, name: string, filesOnly: boolean): SecretResult {
  const fileKey = `${name}_FILE`;
  const hasValue = isSet(env, name);
  const hasFile = isSet(env, fileKey);
  if (hasValue && hasFile) return { problem: { key: name, reason: `set either ${name} or ${fileKey}, not both` } };
  if (hasValue && filesOnly) {
    return { problem: { key: name, reason: `only ${fileKey} is accepted when SECRETS_FILES_ONLY is true` } };
  }
  if (hasFile) return fromFile(fileKey, env[fileKey] ?? '');
  if (hasValue) return wrap(name, env[name] ?? '');
  return { problem: { key: fileKey, reason: `is missing (or ${name})` } };
}

/** Problems for secrets this process must never be given. */
export function refuseSecrets(env: Environment, names: readonly string[]): ConfigProblem[] {
  return names
    .flatMap((name) => [name, `${name}_FILE`])
    .filter((key) => isSet(env, key))
    .map((key) => ({ key, reason: 'this process must never receive this secret' }));
}
