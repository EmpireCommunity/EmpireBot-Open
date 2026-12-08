import path from 'node:path';

import { checkFile, checkImport } from './check-import.js';
import { loaderListeners } from './loaders.js';

/** @param {any} node an expression or TypeScript literal type holding a module name */
function literalValue(node) {
  if (node?.type === 'TSLiteralType') return literalValue(node.literal);
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

/** @type {import('eslint').Rule.RuleModule} */
const imports = {
  meta: { type: 'problem', schema: [], messages: { refused: '{{reason}}' } },
  create(context) {
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/');
    if (!/^(apps|packages)\//.test(file)) return {};
    /** @param {any} node @param {string | null} reason */
    const refuse = (node, reason) => {
      if (reason !== null) context.report({ node, messageId: 'refused', data: { reason } });
    };
    /** @param {any} node @param {any} source */
    const check = (node, source) => {
      const specifier = literalValue(source);
      refuse(node, specifier === null ? 'the imported name must be a literal string' : checkImport(file, specifier));
    };
    return {
      ...loaderListeners((node) => refuse(node, 'loads code the boundaries cannot see: use an import statement')),
      Program: (node) => refuse(node, checkFile(file)),
      ImportDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => {
        if (node.source) check(node, node.source);
      },
      ImportExpression: (node) => check(node, node.source),
      /** @param {any} node */
      TSImportType: (node) => check(node, node.source ?? node.argument),
      /** @param {any} node */
      TSExternalModuleReference: (node) => check(node, node.expression),
    };
  },
};

/** A comment that disables or reconfigures lint must say why: "-- reason". This covers every allowed `any`. */
/** @type {import('eslint').Rule.RuleModule} */
const describedDisable = {
  meta: { type: 'problem', schema: [], messages: { missing: 'Explain this directive with "-- reason".' } },
  create(context) {
    return {
      Program: () => {
        for (const comment of context.sourceCode.getAllComments()) {
          const text = comment.value.trim();
          if (/^eslint(-disable|\s)/.test(text) && !/\s--\s+\S/.test(text) && comment.loc) {
            context.report({ loc: comment.loc, messageId: 'missing' });
          }
        }
      },
    };
  },
};

export default { rules: { imports, 'described-disable': describedDisable } };
