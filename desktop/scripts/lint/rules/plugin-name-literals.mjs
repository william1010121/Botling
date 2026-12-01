import { isTestFile, makeResult } from "../lib.mjs";
import { syntaxOf, syntaxLine, visitSyntax } from "./hub-members.mjs";

const APP_SOURCE = /^(?:desktop\/src|Web\/(?:src|host))\//;
const CATALOG = "desktop/src/core/plugins/catalog.ts";
// Also admit an escape before or within the prefix so escaped literals are checked by the AST.
const CANDIDATE = /["'\x60](?:botling\.|(?:botling|botlin|botli|botl|bot|bo|b)?\\(?=[a-z.\r\n]))/;
const PLUGIN_NAME = /^botling\.[a-z0-9][a-z0-9-]*$/;

export default {
  id: "plugin-name-literals",
  description: "Exact botling.<name> literals in app source outside the plugin catalog",
  run(files) {
    const result = makeResult();
    for (const file of files) {
      if (!APP_SOURCE.test(file.path) || file.path === CATALOG || isTestFile(file.path) || !CANDIDATE.test(file.text)) continue;
      const { ts, source } = syntaxOf(file);
      visitSyntax(ts, source, (node) => {
        if (ts.isStringLiteralLike(node) && PLUGIN_NAME.test(node.text)) {
          result.add("literals", file.path, syntaxLine(source, node), "literal plugin id " + node.text + "; prefer a declared capability");
        }
      });
    }
    return result.done();
  },
};
