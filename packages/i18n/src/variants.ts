/**
 * The variants of a key, as suffixes in this order: `<key>[_female|_male][_<plural category>]`
 * (docs/contracts/packages.md, section 7). The suffixes are reserved.
 */

import type { Gender } from '@empirecommunity/bot-contracts';

export type { Gender };

/** `base` is the key without its suffixes; '' stands for no gender (the neutral form) and no category. */
export interface Variant {
  readonly base: string;
  readonly gender: Gender | '';
  readonly category: string;
}

const SUFFIXED = /^(.+?)(?:_(female|male))?(?:_(zero|one|two|few|many|other))?$/;

export function parseVariant(key: string): Variant {
  const start = key.lastIndexOf('.') + 1;
  const [, name = '', gender = '', category = ''] = SUFFIXED.exec(key.slice(start)) ?? [];
  return { base: key.slice(0, start) + name, gender: gender as Gender | '', category };
}
