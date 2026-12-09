import { parseVariant } from './variants.js';

/** locale -> namespace -> parsed JSON of that namespace file */
export type Catalogs = ReadonlyMap<string, ReadonlyMap<string, unknown>>;

/** Key without suffixes -> gender -> plural categories ('' for none). */
type Keys = ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;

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

function groupVariants(paths: ReadonlySet<string>): Keys {
  const keys = new Map<string, Map<string, Set<string>>>();
  for (const path of paths) {
    const { base, gender, category } = parseVariant(path);
    const forms = keys.get(base) ?? new Map<string, Set<string>>();
    keys.set(base, forms.set(gender, (forms.get(gender) ?? new Set<string>()).add(category)));
  }
  return keys;
}

// A plural key has, in every form it has, exactly the categories of its language.
function pluralProblems(locale: string, key: string, forms: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const expected: readonly string[] = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
  return [...forms].flatMap(([gender, found]) => {
    const name = gender === '' ? key : `${key}_${gender}`;
    return [
      ...expected.filter((category) => !found.has(category)).map((category) => `missing key "${name}_${category}"`),
      ...[...found]
        .filter((category) => !expected.includes(category))
        .map((category) =>
          category === ''
            ? `"${name}" is plural: it takes no form without a category`
            : `"${name}_${category}": not a plural category of this language`,
        ),
    ];
  });
}

function namespaceProblems(keysByLocale: ReadonlyMap<string, Keys>): [locale: string, problem: string][] {
  const all = new Set([...keysByLocale.values()].flatMap((keys) => [...keys.keys()]));
  return [...all].sort().flatMap((key) => {
    const isPlural = [...keysByLocale.values()].some((keys) =>
      [...(keys.get(key)?.values() ?? [])].some((categories) => [...categories].some((category) => category !== '')),
    );
    return [...keysByLocale].flatMap(([locale, keys]): [string, string][] => {
      const forms = keys.get(key);
      if (!forms) return [[locale, `missing key "${key}"`]];
      const neutral: string[] = forms.has('') ? [] : [`"${key}" lacks the form without a gender`];
      const plural = isPlural ? pluralProblems(locale, key, forms) : [];
      return [...neutral, ...plural].map((problem) => [locale, problem]);
    });
  });
}

/**
 * Every locale must have the same namespaces, each with the same keys once the variant suffixes are left out; a plural
 * key has its language's categories and every key has a neutral form. Empty result: parity holds.
 */
export function findParityProblems(catalogs: Catalogs): string[] {
  const namespaces = new Set([...catalogs.values()].flatMap((files) => [...files.keys()]));
  if (namespaces.size === 0) return ['no catalog files found'];

  const problems: string[] = [];
  for (const namespace of [...namespaces].sort()) {
    const keysByLocale = new Map<string, Keys>();
    for (const [locale, files] of catalogs) {
      if (!files.has(namespace)) {
        problems.push(`${locale}: missing namespace "${namespace}"`);
        continue;
      }
      const paths = new Set<string>();
      const invalid: string[] = [];
      collectKeys(files.get(namespace), '', paths, invalid);
      problems.push(...invalid.map((message) => `${locale}/${namespace}: ${message}`));
      keysByLocale.set(locale, groupVariants(paths));
    }
    problems.push(
      ...namespaceProblems(keysByLocale).map(([locale, problem]) => `${locale}/${namespace}: ${problem}`),
    );
  }
  return problems;
}
