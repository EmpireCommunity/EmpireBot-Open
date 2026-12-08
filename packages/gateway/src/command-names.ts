/** Where the texts of a command are in the catalog: `<module>.commands.<rest of the key>`. */
export function commandTextKey(key: string): string {
  const [namespace = '', ...rest] = key.split('.');
  return [namespace, 'commands', ...rest].join('.');
}

export function optionTextKey(commandKey: string, option: string): string {
  return `${commandTextKey(commandKey)}.options.${option}`;
}
