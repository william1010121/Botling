import { isTestFile, makeResult } from "../lib.mjs";
import { syntaxOf, syntaxLine } from "./hub-members.mjs";

const CORE_SERVER = /^desktop\/src\/(?:core|server)\//;
const SHARED_READER = "desktop/src/core/state-file.ts";
const FILE_READ = Symbol("file read");
const FS_NAMESPACE = Symbol("fs namespace");
const FS_READER = Symbol("fs reader");

function importBindings(ts, source) {
  // Keep recognizing the conventional bare names used without ES imports.
  const bindings = new Map([["readFileSync", FS_READER], ["fs", FS_NAMESPACE]]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const fromFs = /^(?:node:)?fs$/.test(statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const namespace = fromFs ? FS_NAMESPACE : undefined;
    if (clause.name) bindings.set(clause.name.text, namespace);
    const named = clause.namedBindings;
    if (!named) continue;
    if (ts.isNamespaceImport(named)) {
      bindings.set(named.name.text, namespace);
      continue;
    }
    for (const binding of named.elements) {
      if (binding.isTypeOnly) continue;
      const reader = fromFs && (binding.propertyName ?? binding.name).text === "readFileSync";
      bindings.set(binding.name.text, reader ? FS_READER : undefined);
    }
  }
  return bindings;
}

function bindingScope(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.values.has(name)) return current;
  }
}

function bindingValue(scope, name) {
  const owner = bindingScope(scope, name);
  const value = owner?.values.get(name);
  // Closures can call imported readers, but local value flow stops at a function boundary.
  if (value === FS_READER || value === FS_NAMESPACE || scope.frame === owner?.frame) return value;
}

function wholeFileValue(ts, expression, scope, readers) {
  if (!expression) return;
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
      ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression)) {
    return wholeFileValue(ts, expression.expression, scope, readers);
  }
  if (ts.isIdentifier(expression)) return bindingValue(scope, expression.text);
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      ts.isStringLiteralLike(expression.right)) {
    return wholeFileValue(ts, expression.left, scope, readers);
  }
  if (!ts.isCallExpression(expression)) return;
  const callee = expression.expression;
  if (ts.isIdentifier(callee)) {
    if (bindingValue(scope, callee.text) === FS_READER || (readers.has(callee.text) && !bindingScope(scope, callee.text))) return FILE_READ;
    if (callee.text === "String" && !bindingScope(scope, callee.text)) return wholeFileValue(ts, expression.arguments[0], scope, readers);
  }
  if (!ts.isPropertyAccessExpression(callee)) return;
  const receiver = callee.expression;
  if (callee.name.text === "readFileSync" && ts.isIdentifier(receiver) &&
      bindingValue(scope, receiver.text) === FS_NAMESPACE) return FILE_READ;
  if (callee.name.text === "toString") return wholeFileValue(ts, receiver, scope, readers);
}

function isJsonParse(ts, callee) {
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
    callee.expression.text === "JSON" && callee.name.text === "parse";
}

function findReads(ts, source, add, sharedReader) {
  const root = { values: importBindings(ts, source) };
  const readers = new Set();
  const parsers = new Map();
  const findings = new Set();
  const valueOf = (expression, scope) => wholeFileValue(ts, expression, scope, readers);

  function walk(node, scope, topLevel = false) {
    if (ts.isFunctionLike(node)) {
      const helper = topLevel && ts.isFunctionDeclaration(node) ? node.name?.text : undefined;
      scope = { parent: scope, values: new Map(), frame: { helper } };
      for (const [index, parameter] of node.parameters.entries()) {
        if (ts.isIdentifier(parameter.name)) scope.values.set(parameter.name.text, index);
      }
    } else if (ts.isBlock(node) || ts.isCatchClause(node) || ts.isForStatement(node) ||
               ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      scope = { parent: scope, values: new Map(), frame: scope.frame };
    }

    const helper = scope.frame?.helper;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (isJsonParse(ts, callee) && !bindingScope(scope, "JSON")) {
        const value = valueOf(node.arguments[0], scope);
        if (value === FILE_READ) findings.add(node);
        if (helper && typeof value === "number") {
          if (!parsers.has(helper)) parsers.set(helper, []);
          parsers.get(helper).push({ index: value, parse: node });
        }
      } else if (ts.isIdentifier(callee) && !bindingScope(scope, callee.text)) {
        for (const { index, parse } of parsers.get(callee.text) ?? []) {
          if (valueOf(node.arguments[index], scope) === FILE_READ) findings.add(parse);
        }
      }
    } else if (helper && ts.isReturnStatement(node) && valueOf(node.expression, scope) === FILE_READ) {
      readers.add(helper);
    }

    ts.forEachChild(node, (child) => walk(child, scope));

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      scope.values.set(node.name.text, valueOf(node.initializer, scope));
    } else if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) &&
               node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
               node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const owner = bindingScope(scope, node.left.text) ?? scope;
      if (owner.frame === scope.frame) {
        owner.values.set(node.left.text,
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? valueOf(node.right, scope) : undefined);
      }
    }
  }

  // Summarize file-local named helpers before callers. A parse helper is counted
  // once at its JSON.parse even if several callers pass it a whole file.
  const helpers = source.statements.filter(ts.isFunctionDeclaration);
  for (const helper of helpers) {
    // The shared reader performs the whole-file parse for its callers.
    if (sharedReader && helper.name?.text === "inspect") continue;
    walk(helper, root, true);
  }
  for (const statement of source.statements) {
    if (!ts.isFunctionDeclaration(statement)) walk(statement, root);
  }
  for (const node of [...findings].sort((a, b) => a.pos - b.pos)) add(node);
}

export default {
  id: "state-file-reads",
  description: "JSON.parse of whole synchronous file reads in core or server",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      if (!CORE_SERVER.test(file.path) || isTestFile(file.path) || !file.text.includes("readFileSync") || !file.text.includes("parse")) continue;
      const { ts, source } = syntaxOf(file);
      findReads(ts, source, (node) => {
        result.add("direct-reads", file.path, syntaxLine(source, node), "use the shared state-file reader for persisted state");
      }, file.path === SHARED_READER);
    }
    return result.done();
  },
};
