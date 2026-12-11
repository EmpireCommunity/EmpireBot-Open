/**
 * What no server can keep a member from. A fixed list of the core's own command keys: no manifest field grants an
 * exemption, and a module cannot declare these keys, because every key starts with the id of its module and "core"
 * is taken.
 */

const MEMBER_DATA = ['core.data.export', 'core.data.delete'];
const NO_RULES = new Set([...MEMBER_DATA, 'core.preferences']);
const ALWAYS_REACHABLE = new Set(MEMBER_DATA);

/** No command rule, deny or cooldown override applies. */
export const acceptsNoCommandRule = (command: string): boolean => NO_RULES.has(command);

/** Runs for a blocked member too, and whatever the module switches say. */
export const skipsBlockAndModuleSwitch = (command: string): boolean => ALWAYS_REACHABLE.has(command);
