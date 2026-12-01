import { isTestFile, makeResult } from "../lib.mjs";
import { syntaxOf, syntaxLine, visitSyntax } from "./hub-members.mjs";

const CORE_SERVER = /^desktop\/src\/(?:core|server)\//;

export default {
  id: "state-file-reads",
  description: "Direct JSON.parse(readFileSync(...)) in core or server",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      if (!CORE_SERVER.test(file.path) || isTestFile(file.path) || !file.text.includes("readFileSync") || !file.text.includes("parse")) continue;
      const { ts, source } = syntaxOf(file);
      visitSyntax(ts, source, (node) => {
        if (!ts.isCallExpression(node)) return;
        const parse = node.expression;
        if (!ts.isPropertyAccessExpression(parse) || !ts.isIdentifier(parse.expression) ||
            parse.expression.text !== "JSON" || parse.name.text !== "parse") return;
        const read = node.arguments[0];
        if (!read || !ts.isCallExpression(read)) return;
        const callee = read.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
        if (ts.isIdentifier(name) && name.text === "readFileSync") {
          result.add("direct-reads", file.path, syntaxLine(source, node), "use the shared state-file reader for persisted state");
        }
      });
    }
    return result.done();
  },
};
