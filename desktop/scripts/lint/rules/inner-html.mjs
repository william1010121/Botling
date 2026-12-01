import { isTestFile, makeResult } from "../lib.mjs";
import { syntaxOf, syntaxLine, visitSyntax } from "./hub-members.mjs";

const SURFACES = ["Web/src/", "desktop/src/renderer/"];

function assignsInnerHtml(ts, node) {
  if (!ts.isBinaryExpression(node)) return false;
  const operator = node.operatorToken.kind;
  if (operator < ts.SyntaxKind.FirstAssignment || operator > ts.SyntaxKind.LastAssignment) return false;
  const target = node.left;
  if (ts.isPropertyAccessExpression(target)) return target.name.text === "innerHTML";
  return ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) &&
    target.argumentExpression.text === "innerHTML";
}

export default {
  id: "inner-html",
  description: "Assignments to innerHTML in Web/src and the renderer, counted separately",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      const surface = SURFACES.find((prefix) => file.path.startsWith(prefix));
      if (!surface || isTestFile(file.path) || !file.text.includes("innerHTML")) continue;
      const { ts, source } = syntaxOf(file);
      visitSyntax(ts, source, (node) => {
        if (assignsInnerHtml(ts, node)) {
          result.add(surface.slice(0, -1), file.path, syntaxLine(source, node), "assigning innerHTML; prefer DOM nodes or the shared sanitizer");
        }
      });
    }
    return result.done();
  },
};
