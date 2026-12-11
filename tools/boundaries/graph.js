// Allowed dependencies between our packages: docs/contracts/packages.md, section 1.
export const OWN_SCOPE = '@empirecommunity/';
export const PACKAGE_PREFIX = `${OWN_SCOPE}bot-`;

const BASE = ['contracts', 'i18n', 'db', 'core', 'domain'];

/** @type {ReadonlyMap<string, readonly string[]>} package folder -> package folders it may import */
export const ALLOWED = new Map([
  ['contracts', []],
  ['i18n', ['contracts']],
  ['db', ['contracts']],
  ['core', ['contracts', 'i18n', 'db']],
  ['domain', ['contracts', 'i18n', 'db', 'core']],
  ['modules', BASE],
  ['gateway', [...BASE, 'modules']],
  ['web', [...BASE, 'modules']],
  ['panel', ['contracts', 'i18n']],
]);

/** The part of a module each host may load besides the manifest. Hosts not listed here get the manifest only. */
export const MODULE_PART = new Map([
  ['packages/gateway', 'bot'],
  ['packages/web', 'web'],
  ['apps/bot', 'bot'],
  ['apps/web', 'web'],
]);
