import { isTestFile, makeResult } from "../lib.mjs";
import { syntaxOf, syntaxLine, visitSyntax } from "./hub-members.mjs";

// Candidate may be any empty block. The AST distinguishes catch bodies from other blocks.
const EMPTY_BLOCK = /\{(?:[\s;]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*\}/;
const SOURCE = /^(?:desktop\/(?:src|builtin-plugins)|Web\/(?:src|host))\//;

export default {
  id: "swallowed-catch",
  description: "Empty catch blocks, including blocks containing only comments",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      if (!SOURCE.test(file.path) || isTestFile(file.path) || !file.text.includes("catch") || !EMPTY_BLOCK.test(file.text)) continue;
      const { ts, source } = syntaxOf(file);
      visitSyntax(ts, source, (node) => {
        if (ts.isCatchClause(node) && node.block.statements.every(ts.isEmptyStatement)) {
          result.add("empty-blocks", file.path, syntaxLine(source, node), "empty catch block; handle the error or record why it is ignored");
        }
      });
    }
    return result.done();
  },
};
