// Ways to load code without an import statement. They would walk around the boundaries, so apps and packages
// do not use them. This stops accidents and plain bypasses; code review is the control against a determined author.
const LOADER_NAMES = new Set(['createRequire', 'getBuiltinModule']);
const IMPORT_META_ALLOWED = new Set(['url', 'dirname', 'filename']);
const REQUIRE_HOLDERS = new Set(['module', 'globalThis', 'mainModule']);
const KEYED_NODES = new Set(['Property', 'PropertyDefinition', 'MethodDefinition', 'TSPropertySignature', 'TSMethodSignature']);

/** @param {any} node */
const nameOf = (node) => node?.name ?? node?.property?.name;

/**
 * Whether this "require" is only a property name, as in { require: true } or options.require.
 * @param {any} node
 */
function isPropertyName(node) {
  const { parent } = node;
  if (parent.type === 'MemberExpression') {
    return parent.property === node && !parent.computed && !REQUIRE_HOLDERS.has(nameOf(parent.object));
  }
  const isKey = KEYED_NODES.has(parent.type) && parent.key === node && !parent.computed && !parent.shorthand;
  return isKey && parent.parent.type !== 'ObjectPattern';
}

/**
 * @param {(node: any) => void} report
 * @returns {import('eslint').Rule.RuleListener}
 */
export function loaderListeners(report) {
  return {
    /** @param {any} node */
    Identifier: (node) => {
      if (LOADER_NAMES.has(node.name) || (node.name === 'require' && !isPropertyName(node))) report(node);
    },
    /** @param {any} node */
    'MemberExpression[computed=true]': (node) => {
      const key = node.property.value;
      if (key === 'require' || LOADER_NAMES.has(key)) report(node);
    },
    /** @param {any} node */
    MetaProperty: (node) => {
      if (node.meta.name !== 'import') return;
      const { parent } = node;
      const isAllowed = parent.type === 'MemberExpression' && !parent.computed;
      if (!isAllowed || !IMPORT_META_ALLOWED.has(parent.property.name)) report(node);
    },
  };
}
