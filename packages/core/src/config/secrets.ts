import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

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

// The same rule as read_password in docker/postgres/roles.sh, so that both ends of a password agree: only the line
// ends at the end are removed, and nothing is trimmed. A Unicode space is part of the value.
function wrap(key: string, raw: string): SecretResult {
  let end = raw.length;
  while (raw[end - 1] === '\n') end -= 1;
  const value = raw.slice(0, end);
  if (value === '') return { problem: { key, reason: 'is empty' } };
  if (CONTROL_CHARACTER.test(value)) {
    return { problem: { key, reason: 'must hold a single line with no control character' } };
  }
  if (value.startsWith(' ') || value.endsWith(' ')) {
    return { problem: { key, reason: 'must not start or end with a space' } };
  }
  return { secret: new Secret(value) };
}

/** Reads an open file up to one byte past the limit, so that a larger one is seen without being held. */
function readLimited(descriptor: number): Buffer {
  const buffer = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
  let length = 0;
  let read: number;
  do {
    read = readSync(descriptor, buffer, length, buffer.length - length, null);
    length += read;
  } while (read > 0 && length < buffer.length);
  return buffer.subarray(0, length);
}

// Opened once, so that what is checked is what is read. Without blocking, so that a pipe cannot stall the start.
function readFileOnce(key: string, path: string): SecretResult {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(descriptor).isFile()) return { problem: { key, reason: 'is not a regular file' } };
    const content = readLimited(descriptor);
    if (content.length > MAX_SECRET_FILE_BYTES) return { problem: { key, reason: 'file is too large' } };
    return wrap(key, content.toString('utf8'));
  } finally {
    closeSync(descriptor);
  }
}

// The path and the operating system message stay out: both are configuration values.
function fromFile(key: string, path: string): SecretResult {
  try {
    return readFileOnce(key, path);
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
