// Parse only files that match a rule's cheap prefilter. Share syntax trees within a lint run;
// a fresh source record (as used for a planted violation) gets a fresh tree.
import { createRequire } from "node:module";
import { isTestFile, makeResult } from "../lib.mjs";

const require = createRequire(import.meta.url);
const syntaxTrees = new WeakMap();
let ts;

export function syntaxOf(file) {
  let tree = syntaxTrees.get(file);
  if (!tree) {
    ts ??= require("typescript");
    const source = ts.createSourceFile(file.path, file.text, {
      languageVersion: ts.ScriptTarget.Latest,
      jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
    });
    tree = { ts, source };
    syntaxTrees.set(file, tree);
  }
  return tree;
}

export function visitSyntax(ts, node, visit) {
  function walk(child) {
    visit(child);
    ts.forEachChild(child, walk);
  }
  walk(node);
}

export function syntaxLine(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

const HUBS = new Map([
  ["desktop/src/core/server.ts", "Core"],
  ["desktop/src/core/bot.ts", "Bot"],
  ["desktop/src/core/server/options.ts", "CoreOptions"],
]);

function wholeHostTypes(ts, source) {
  const hostNames = new Set(["Core", "Bot"]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if (binding.propertyName && hostNames.has(binding.propertyName.text)) hostNames.add(binding.name.text);
    }
  }
  return hostNames;
}

function isWholeHost(ts, type, hostNames) {
  if (!type) return false;
  if (ts.isParenthesizedTypeNode(type)) return isWholeHost(ts, type.type, hostNames);
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
    return type.types.some((part) => isWholeHost(ts, part, hostNames));
  }
  if (!ts.isTypeReferenceNode(type)) return false;
  const name = ts.isQualifiedName(type.typeName) ? type.typeName.right.text : type.typeName.text;
  return hostNames.has(name) ||
    (name === "Readonly" && isWholeHost(ts, type.typeArguments?.[0], hostNames));
}

function isForwarder(ts, member) {
  if (!ts.isMethodDeclaration(member) && !ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member)) return false;
  const statements = member.body?.statements;
  if (statements?.length !== 1) return false;
  const statement = statements[0];
  if (!ts.isReturnStatement(statement) && !ts.isExpressionStatement(statement)) return false;
  let expression = statement.expression;
  if (!expression) return false;
  if (ts.isAwaitExpression(expression)) expression = expression.expression;
  if (ts.isCallExpression(expression)) expression = expression.expression;
  else if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) expression = expression.left;
  return ts.isPropertyAccessExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword;
}

function countHub(ts, declaration, hub, add) {
  for (const member of declaration.members) {
    add(hub + "|members", member, "member of " + hub);
    if (isForwarder(ts, member)) add(hub + "|forwarders", member, "forwarding member of " + hub);
    if (ts.isConstructorDeclaration(member)) {
      for (const parameter of member.parameters) {
        if (ts.isParameterPropertyDeclaration(parameter, member)) {
          add(hub + "|members", parameter, "constructor parameter property of " + hub);
        }
      }
    }
  }
}

export default {
  id: "hub-members",
  description: "Core, Bot and CoreOptions members; hub forwarders; whole-host constructors per file",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      if (!file.path.startsWith("desktop/src/") || isTestFile(file.path)) continue;
      const hub = HUBS.get(file.path);
      const checkConstructors = /\bconstructor\b/.test(file.text) && /\b(?:Core|Bot)\b/.test(file.text);
      if (!hub && !checkConstructors) continue;
      const { ts, source } = syntaxOf(file);
      const hostNames = wholeHostTypes(ts, source);
      const add = (key, node, message) => result.add(key, file.path, syntaxLine(source, node), message);
      visitSyntax(ts, source, (node) => {
        const isClass = ts.isClassDeclaration(node) || ts.isClassExpression(node);
        if (hub && (isClass || ts.isInterfaceDeclaration(node)) && node.name?.text === hub) {
          countHub(ts, node, hub, add);
        }
        if (checkConstructors && isClass && node.members.some((member) =>
          ts.isConstructorDeclaration(member) && member.parameters.some((p) => isWholeHost(ts, p.type, hostNames)))) {
          add("whole-host|" + file.path, node, "constructor takes the whole Core or Bot; use a narrow host type");
        }
      });
    }
    return result.done();
  },
};
