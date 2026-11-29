/** Deterministic text width (no DOM): CJK = 1em, Latin ≈ .56em, digits .6em, narrow punctuation .3em. */
export function textWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x2e80 && c <= 0xffef) em += 1;
    else if (/[0-9]/.test(ch)) em += 0.6;
    else if (/[ il.,:;'|!()[\]·]/.test(ch)) em += 0.3;
    else if (/[A-Z@MW%&]/.test(ch)) em += 0.68;
    else em += 0.56;
  }
  return em * fontSize;
}

/** Greedy wrap into lines no wider than maxWidth; CJK can break anywhere, Latin at spaces. */
export function wrapText(text: string, fontSize: number, maxWidth: number, maxLines = 3): string[] {
  const tokens = text.match(/[⺀-￯]|[^\s⺀-￯]+|\s+/g) ?? [];
  const lines: string[] = [];
  let line = '';
  for (const token of tokens) {
    const next = line + token;
    if (line && textWidth(next.trimEnd(), fontSize) > maxWidth) {
      lines.push(line.trim());
      line = token.trimStart();
    } else line = next;
  }
  if (line.trim()) lines.push(line.trim());
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = kept[maxLines - 1].replace(/.$/u, '…');
    return kept;
  }
  return lines;
}

/** Round for SVG output so markup is stable across platforms. */
export const r1 = (v: number) => Math.round(v * 10) / 10;
