import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { MAX_BUNDLE_BYTES, bundleMatches } from "../../src/contract/bundle-ref";

const vectors = [
  { name: "empty input", chunks: [] },
  { name: "uneven chunks crossing a hash block", chunks: ["a".repeat(55), "b".repeat(10), "", "c".repeat(70)] },
  { name: "non-ASCII UTF-8", chunks: ["\uFEFF台灣", "é", "🦉"] },
  { name: "input at the bundle cap", chunks: ["a".repeat(MAX_BUNDLE_BYTES - 1), "z"] },
];

it.each(vectors)("matches the incremental digest for $name", async ({ chunks }) => {
  const digest = createHash("sha256");
  for (const chunk of chunks) digest.update(chunk, "utf8");
  const ref = `sha256:${digest.digest("hex")}`;
  expect(await bundleMatches(chunks.join(""), ref)).toBe(true);
});

it("rejects missing bundle text when the reference names the empty bundle", async () => {
  const ref = `sha256:${createHash("sha256").digest("hex")}`;
  expect(await Reflect.apply(bundleMatches, undefined, [undefined, ref])).toBe(false);
});
