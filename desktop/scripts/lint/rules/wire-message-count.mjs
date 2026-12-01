import { isTestFile, makeResult, resolveRelative } from "../lib.mjs";
import { syntaxOf, syntaxLine } from "./hub-members.mjs";

const PROTOCOL = "desktop/src/protocol/";
const REGISTRIES = [
  [PROTOCOL + "messages.ts", "MESSAGES"],
  [PROTOCOL + "messages-m3.ts", "WIRE_MESSAGES"],
];

function bindingsFor(ts, source, path) {
  const imports = new Map();
  const values = new Map();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) {
          values.set(declaration.name.text, declaration.initializer);
        }
      }
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const target = resolveRelative(path, statement.moduleSpecifier.text)?.replace(/\.(?:m?[jt]s)$/, "");
    const binding = statement.importClause?.namedBindings;
    if (!target || !binding || !ts.isNamedImports(binding)) continue;
    for (const entry of binding.elements) {
      imports.set(entry.name.text, [target, (entry.propertyName ?? entry.name).text]);
    }
  }
  return { ts, source, imports, values };
}

function unwrap(ts, node) {
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    node = node.expression;
  }
  return node;
}

function collectTags(modules, roots) {
  const tags = new Map();
  const seen = new Set();
  const active = new Set();
  const hard = [];

  function collect(path, name) {
    const module = modules.get(path);
    const value = module?.values.get(name);
    const key = path + ":" + name;
    if (active.has(key)) {
      hard.push({ file: path + ".ts", line: 1, message: "cyclic wire registry reference " + name });
      return;
    }
    if (seen.has(key)) return;
    seen.add(key);
    active.add(key);
    if (value) {
      const { ts, source, imports } = module;
      const object = unwrap(ts, value);
      const follow = (identifier) => collect(...(imports.get(identifier.text) ?? [path, identifier.text]));
      const fail = (node) => hard.push({
        file: source.fileName,
        line: syntaxLine(source, node),
        message: "wire registry keys must be statically countable",
      });
      if (ts.isIdentifier(object)) follow(object);
      else if (ts.isObjectLiteralExpression(object)) {
        for (const property of object.properties) {
          if (ts.isSpreadAssignment(property)) {
            const spread = unwrap(ts, property.expression);
            if (ts.isIdentifier(spread)) follow(spread);
            else fail(property);
            continue;
          }
          const name = property.name;
          const tag = ts.isComputedPropertyName(name) ? name.expression : name;
          if (ts.isStringLiteralLike(tag) || (!ts.isComputedPropertyName(name) && ts.isIdentifier(tag))) {
            tags.set(tag.text, { file: source.fileName, line: syntaxLine(source, property) });
          } else fail(property);
        }
      } else fail(object);
    } else {
      hard.push({ file: path + ".ts", line: 1, message: "cannot find wire registry table " + name });
    }
    active.delete(key);
  }

  for (const [path, name] of roots) collect(path.replace(/\.ts$/, ""), name);
  return { tags, hard };
}

export default {
  id: "wire-message-count",
  description: "Distinct message tags accepted by the protocol v1 registries",
  run(files) {
    const result = makeResult();
    const modules = new Map();
    for (const file of files) {
      if (!file.path.startsWith(PROTOCOL) || isTestFile(file.path) || !/\.m?ts$/.test(file.path)) continue;
      const { ts, source } = syntaxOf(file);
      modules.set(file.path.replace(/\.m?ts$/, ""), bindingsFor(ts, source, file.path));
    }
    const { tags, hard } = collectTags(modules, REGISTRIES);
    for (const [tag, { file, line }] of tags) {
      const message = "wire v1 message tag " + JSON.stringify(tag);
      result.add("message-types", file, line, message);
      // Removing one tag must not pay for adding a different one to the frozen protocol.
      result.add("tag|" + tag, file, line, message);
    }
    return result.done({ hard });
  },
};
