/** Where the texts of a command are in the catalog: `<module>.commands.<rest of the key>`. */
export function commandTextKey(key: string): string {
  const [namespace = '', ...rest] = key.split('.');
  return [namespace, 'commands', ...rest].join('.');
}

export function optionTextKey(commandKey: string, option: string): string {
  return `${commandTextKey(commandKey)}.options.${option}`;
}

/** The core declares its commands like a module, with keys "core.*", under the slash command /bot. */
export const slashRoot = (moduleId: string): string => (moduleId === 'core' ? 'bot' : moduleId);

/** How an interaction names a slash command: its key, with the name Discord knows in front. */
export function slashPath(key: string): string {
  const [namespace = '', ...rest] = key.split('.');
  return [slashRoot(namespace), ...rest].join('.');
}
