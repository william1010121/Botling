// The prompt builder gives the bytes the patch chain gave (prompt architecture M1, design.md §6): every case of the render matrix
// (test/helpers/prompt-matrix.ts: engine pairs × bot kinds × settings × plugin sections, 15,792 cases) must hash to what
// test/fixtures/prompt-matrix.json recorded before the builder replaced `desktopPrompts`' replace / += / insertAfterLine chain.
// A prompt change made on purpose re-records the fixture (PROMPT_MATRIX_RECORD=1) in the same commit, and the commit says so (CS-04:
// search every test that reads the fixture).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { desktop } from "../helpers";
import { allCases, describeCase, digestCase } from "../helpers/prompt-matrix";

// The runtime gate of the Antigravity worker prompt is source-only; the matrix flips it per case.
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => (globalThis as { __promptMatrixAgyRuntime?: boolean }).__promptMatrixAgyRuntime !== false }));

const FIXTURE = join(desktop, "test", "fixtures", "prompt-matrix.json");
const cases = allCases();
const CHUNK = 1000;

if (process.env.PROMPT_MATRIX_RECORD === "1") {
  it("records the matrix", () => {
    const hashes = cases.map(digestCase);
    const perLine = 100;
    const lines: string[] = [];
    for (let at = 0; at < hashes.length; at += perLine) lines.push(hashes.slice(at, at + perLine).join(""));
    const about = JSON.parse(readFileSync(FIXTURE, "utf8")).about;
    writeFileSync(FIXTURE, `{\n  "about": ${JSON.stringify(about)},\n  "cases": ${hashes.length},\n  "perLine": ${perLine},\n  "hashes": [\n${lines.map((line) => `    "${line}"`).join(",\n")}\n  ]\n}\n`);
  });
} else {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: number; perLine: number; hashes: string[] };
  const recorded = fixture.hashes.join("");

  describe("the render matrix is byte-identical to what the patch chain wrote", () => {
    it("has as many cases as were recorded", () => {
      expect(cases.length).toBe(fixture.cases);
      expect(recorded.length).toBe(fixture.cases * 16);
    });
    for (let from = 0; from < cases.length; from += CHUNK) {
      it(`cases ${from}–${Math.min(from + CHUNK, cases.length) - 1}`, () => {
        const wrong: string[] = [];
        for (let at = from; at < Math.min(from + CHUNK, cases.length); at++) {
          if (digestCase(cases[at]!) !== recorded.slice(at * 16, at * 16 + 16)) wrong.push(`#${at} ${describeCase(cases[at]!)}`);
        }
        // The first few say which setting broke; the count says how far it reaches.
        expect({ differing: wrong.length, first: wrong.slice(0, 3) }).toEqual({ differing: 0, first: [] });
      }, 60_000);
    }
  });
}
