// The shell's seven *-text.ts files keep every word they showed before their words moved into the one dictionary (Web/src/locales):
// each export, in each language (and the ones that fall back to English), gives the same text for the same samples. The golden was
// made from the files as they were before the move (test/helpers/shell-text-collect.ts says how it is collected).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { shellTextOutputs } from "../helpers/shell-text-collect";

const golden = JSON.parse(readFileSync(new URL("../fixtures/shell-text-golden.json", import.meta.url), "utf8")) as Record<string, Record<string, unknown>>;
const outputs = shellTextOutputs();

describe("shell text files", () => {
  it("cover the seven files", () => {
    expect(Object.keys(outputs).sort()).toEqual(["approval", "botSettings", "chrome", "discuss", "externalMcp", "skills", "workerLimit"]);
    expect(Object.keys(golden).sort()).toEqual(Object.keys(outputs).sort());
  });

  for (const file of Object.keys(golden)) {
    for (const lang of Object.keys(golden[file]!)) {
      it(`${file} says the same words in ${lang}`, () => {
        expect(outputs[file]![lang]).toEqual(golden[file]![lang]);
      });
    }
  }

  it("a language the shell does not have is English", () => {
    for (const file of Object.keys(outputs)) {
      expect(outputs[file]!.fr, file).toEqual(outputs[file]!.en);
      expect(outputs[file]!.null, file).toEqual(outputs[file]!.en);
    }
  });

  it("the two languages differ wherever the old files had two words (a file is not collapsed into one language)", () => {
    for (const file of Object.keys(outputs)) expect(outputs[file]!["zh-Hant"], file).not.toEqual(outputs[file]!.en);
  });
});
