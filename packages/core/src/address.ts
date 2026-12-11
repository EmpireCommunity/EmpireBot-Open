import { isIP } from 'node:net';

/** The one rule for what may be a network address, used on logs and on job data. */

const DOTTED_QUAD = /\d{1,3}(?:\.\d{1,3}){3}/g;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/;

// An IPv4 address anywhere in the value. Every IPv6 address has two colons or more, and so do other things that are not
// an id or a code; a time is the one exception.
export function looksLikeAddress(value: string): boolean {
  if ([...value.matchAll(DOTTED_QUAD)].some(([candidate]) => isIP(candidate) === 4)) return true;
  return value.indexOf(':') !== value.lastIndexOf(':') && !ISO_TIME.test(value);
}
