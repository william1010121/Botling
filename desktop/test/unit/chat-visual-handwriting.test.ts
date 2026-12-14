// The diagram lettering read from the source tree (no mocks): handwritingCss finds the fonts, the HarfBuzz subsetter and
// the font licences in desktop/assets/chat-visual when it runs from src/ (the built worker reads assets/ beside itself,
// chat-visual-build.test.ts).
import { expect, it } from "vitest";
import { handwritingCss } from "../../src/chat-visual/lib/handwriting";

it("embeds a subset of each lettering font with its licence, for exactly the label characters used", () => {
  const css = handwritingCss('<svg><text data-sk-label="Ab &amp; 標題">x</text><text data-sk-label="Ab">y</text></svg>');
  expect(css).toContain('font-family:"Report Kalam"');
  expect(css).toContain('font-family:"Report WenKai"');
  expect(css).toContain("Indian Type Foundry");
  expect(css).toContain("The LXGW WenKai Project Authors");
  const fonts = [...css.matchAll(/data:font\/ttf;base64,([A-Za-z0-9+/=]+)/g)].map((match) => Buffer.from(match[1]!, "base64"));
  expect(fonts).toHaveLength(2);
  for (const font of fonts) expect(font.readUInt32BE(0)).toBe(0x00010000);
  // Latin only: no CJK font at all; no labels: nothing.
  expect(handwritingCss('<svg><text data-sk-label="Ab">x</text></svg>')).not.toContain("Report WenKai");
  expect(handwritingCss("<svg/>")).toBe("");
});
