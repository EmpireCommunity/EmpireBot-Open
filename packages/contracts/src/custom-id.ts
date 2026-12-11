/**
 * `<module>:v1:<action>:<short id>` (docs/contracts/module.md). What arrives from Discord is untrusted input: it is
 * parsed strictly, and a value that parses still proves nothing about who may use it.
 */
export const CUSTOM_ID_VERSION = 'v1';
export const MAX_CUSTOM_ID_LENGTH = 100;

const MODULE = /^(?=.{1,32}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ACTION = /^[a-z0-9-]{1,32}$/;
const SHORT_ID = /^[A-Za-z0-9_-]{1,30}$/;

export interface CustomIdParts {
  readonly module: string;
  readonly action: string;
  readonly shortId: string;
}

/** The parts, or null for anything that is not exactly this format. */
export function parseCustomId(value: unknown): CustomIdParts | null {
  if (typeof value !== 'string' || value.length > MAX_CUSTOM_ID_LENGTH) return null;
  const parts = value.split(':');
  const [module = '', version, action = '', shortId = ''] = parts;
  if (parts.length !== 4 || version !== CUSTOM_ID_VERSION) return null;
  if (!MODULE.test(module) || !ACTION.test(action) || !SHORT_ID.test(shortId)) return null;
  return { module, action, shortId };
}

export function buildCustomId({ module, action, shortId }: CustomIdParts): string {
  const value = [module, CUSTOM_ID_VERSION, action, shortId].join(':');
  if (parseCustomId(value) === null) throw new Error(`invalid custom id parts of module ${module}`);
  return value;
}
