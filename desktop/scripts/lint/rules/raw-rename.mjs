import { isTestFile, makeResult } from "../lib.mjs";
import { syntaxOf, syntaxLine, visitSyntax } from "./hub-members.mjs";

const SOURCE = /^(?:desktop\/(?:src|builtin-plugins)|Web\/(?:src|host))\//;
const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/;
const RENAME = /^(?:renameSync|rename)$/;
const ATOMIC_HELPERS = new Map([
  ["desktop/src/core/durable/atomic.ts", new Set(["writeFileAtomic", "replaceFile"])],
  ["desktop/builtin-plugins/botling.catchup/src/util.ts", new Set(["writeFileAtomic"])],
]);

function renameBindings(ts, source) {
  const functions = new Set(["renameSync", "rename"]);
  const namespaces = new Set(["fs", "fsp"]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        !FS_MODULE.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) namespaces.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const binding of bindings.elements) {
      const imported = (binding.propertyName ?? binding.name).text;
      if (RENAME.test(imported)) functions.add(binding.name.text);
      if (imported === "promises") namespaces.add(binding.name.text);
    }
  }
  return { functions, namespaces };
}

function isFsReceiver(ts, expression, namespaces) {
  if (ts.isIdentifier(expression)) return namespaces.has(expression.text);
  return ts.isPropertyAccessExpression(expression) && expression.name.text === "promises" &&
    ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text);
}

function isRenameCall(ts, node, bindings) {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return bindings.functions.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    return RENAME.test(callee.name.text) && isFsReceiver(ts, callee.expression, bindings.namespaces);
  }
  return ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) &&
    RENAME.test(callee.argumentExpression.text) && isFsReceiver(ts, callee.expression, bindings.namespaces);
}

export default {
  id: "raw-rename",
  description: "File renames outside the atomic-write implementation; build scripts and tests excluded",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      if (!SOURCE.test(file.path) || isTestFile(file.path) || !/\brename(?:Sync)?\b/.test(file.text)) continue;
      const { ts, source } = syntaxOf(file);
      const bindings = renameBindings(ts, source);
      const exempt = ATOMIC_HELPERS.get(file.path);
      for (const statement of source.statements) {
        if (ts.isFunctionDeclaration(statement) && exempt?.has(statement.name?.text)) continue;
        visitSyntax(ts, statement, (node) => {
          if (isRenameCall(ts, node, bindings)) {
            result.add("calls", file.path, syntaxLine(source, node), "raw filesystem rename; use the shared atomic writer for file replacement");
          }
        });
      }
    }
    return result.done();
  },
};
