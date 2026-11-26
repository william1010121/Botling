import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { expectLightLookColours } from "./helpers/light-look-colors";

const repo = join(__dirname, "../../..");
const sheets = [
  "desktop/builtin-plugins/botling.catchup/catchup.css",
  "desktop/builtin-plugins/botling.chat-extras/src/chat-extras.css",
  "desktop/builtin-plugins/botling.deps/src/deps.css",
  "desktop/builtin-plugins/botling.usage/src/usage.css",
  "desktop/builtin-plugins/botling.whiteboard/src/board.css",
];

describe("the light look in migrated plugins", () => {
  it.each(sheets)("%s", (path) => {
    expectLightLookColours(path, readFileSync(join(repo, path), "utf8"));
  });
});
