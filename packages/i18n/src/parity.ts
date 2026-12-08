/** locale -> namespace -> parsed JSON of that namespace file */
export type Catalogs = ReadonlyMap<string, ReadonlyMap<string, unknown>>;

const isTree = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function collectKeys(node: unknown, path: string, keys: Set<string>, problems: string[]): void {
  if (isTree(node)) {
    for (const [name, child] of Object.entries(node)) {
      collectKeys(child, path === '' ? name : `${path}.${name}`, keys, problems);
    }
  } else if (typeof node === 'string' && node.trim() !== '' && path !== '') {
    keys.add(path);
  } else {
    problems.push(`${path || '(root)'}: expected a non-empty string or an object`);
  }
}

/** Every locale must have the same namespaces, each with the same keys. Empty result: parity holds. */
export function findParityProblems(catalogs: Catalogs): string[] {
  const namespaces = new Set([...catalogs.values()].flatMap((files) => [...files.keys()]));
  if (namespaces.size === 0) return ['no catalog files found'];

  const problems: string[] = [];
  for (const namespace of [...namespaces].sort()) {
    const keysByLocale = new Map<string, Set<string>>();
    for (const [locale, files] of catalogs) {
      if (!files.has(namespace)) {
        problems.push(`${locale}: missing namespace "${namespace}"`);
        continue;
      }
      const keys = new Set<string>();
      const invalid: string[] = [];
      collectKeys(files.get(namespace), '', keys, invalid);
      problems.push(...invalid.map((message) => `${locale}/${namespace}: ${message}`));
      keysByLocale.set(locale, keys);
    }
    const allKeys = new Set([...keysByLocale.values()].flatMap((keys) => [...keys]));
    for (const [locale, keys] of keysByLocale) {
      for (const key of [...allKeys].sort()) {
        if (!keys.has(key)) problems.push(`${locale}/${namespace}: missing key "${key}"`);
      }
    }
  }
  return problems;
}
