import { readChatCss } from "./chat-css";

/** The chat's spacing tokens (`--chat-gutter`, `--chat-inset`, `--chat-overlay-inset`) as written in `:root` (outside any @media), e.g. "16px". */
export function chatTokens(): Record<string, string> {
  const out: Record<string, string> = {};
  const root = readChatCss().match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
  for (const [, name, value] of root.matchAll(/(--chat-[a-z-]+):\s*([^;]+);/g)) out[name!] = value!.trim();
  return out;
}

/**
 * The pixels a length stands for when it is a token or a `calc()` of tokens and pixels ("var(--chat-overlay-inset)", "calc(var(--chat-overlay-inset) + 26px)", "6px").
 * jsdom keeps `var()` as written (and drops a shorthand that has one), so a test that measures a bar or a padding resolves it here. "" and "auto" are 0.
 */
export function resolvePx(value: string): number {
  const tokens = chatTokens();
  const filled = value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => tokens[name] ?? "0px").trim();
  if (!filled || filled === "auto") return 0;
  const expression = filled.replace(/^calc\(/, "(").replace(/(\d)px/g, "$1");
  if (!/^[\d\s.+\-*/()]+$/.test(expression)) return parseFloat(filled) || 0;
  return Function(`"use strict"; return (${expression});`)() as number;
}
