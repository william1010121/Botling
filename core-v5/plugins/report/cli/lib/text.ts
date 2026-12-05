export function escXml(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Deterministic text width (no DOM): CJK = 1em, with separate estimates for narrow and wide Latin glyphs. */
export function textWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x2e80 && c <= 0xffef) || c >= 0x1f000) em += 1;
    else if (/[0-9]/.test(ch)) em += 0.6;
    else if (/[ il.,:;'|!()[\]·]/.test(ch)) em += 0.3;
    else if (/[MW@%]/.test(ch)) em += 0.93;
    else if (/[A-Z&]/.test(ch)) em += 0.68;
    else em += 0.56;
  }
  return em * fontSize;
}

/** Wrap at Latin word breaks or CJK characters, splitting long identifiers only when needed. */
export function wrapText(text: string, fontSize: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    const words = paragraph.match(/[⺀-￯]|[^\s⺀-￯]+|\s+/g) ?? [];
    let line = '';
    const append = (token: string) => {
      if (line && textWidth((line + token).trimEnd(), fontSize) > maxWidth) {
        lines.push(line.trimEnd());
        line = '';
      }
      line += line ? token : token.trimStart();
    };
    for (const word of words) {
      if (textWidth(word.trim(), fontSize) <= maxWidth) append(word);
      else for (const char of word) append(char);
    }
    if (line.trim()) lines.push(line.trimEnd());
  }
  return lines;
}

/** Round for SVG output so markup is stable across platforms. */
export const r1 = (v: number) => Math.round(v * 10) / 10;
