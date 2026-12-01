// A push splitter for newline-delimited JSON streams (one copy; the probe clients use it).
// Works on bytes, so a multi-byte UTF-8 character split across chunks is decoded whole: 0x0A never occurs inside one.

export interface NdjsonOptions {
  /** Longest line in bytes, not counting its "\n" or one trailing "\r". A line of exactly this size is accepted. */
  maxLineBytes: number;
  onLine: (line: string) => void;
  /** An over-cap line is dropped and reported once; the stream continues with the next line. */
  onOversize?: () => void;
}

export interface NdjsonSplitter {
  push(chunk: Buffer | string): void;
  /** Delivers a final line that has no newline yet (the stream ended). */
  end(): void;
}

const NEWLINE = 0x0a;
const RETURN = 0x0d;

/** Blank lines are skipped. A line is delivered with its "\r\n" / "\n" removed. */
export function ndjsonLines(options: NdjsonOptions): NdjsonSplitter {
  const { maxLineBytes, onLine, onOversize } = options;
  let parts: Buffer[] = [];
  let size = 0;
  let discarding = false; // The current line is over the cap: skip bytes up to its newline.

  const deliver = (bytes: Buffer) => {
    let end = bytes.length;
    if (end > 0 && bytes[end - 1] === RETURN) end--;
    if (end === 0) return;
    if (end > maxLineBytes) { onOversize?.(); return; }
    onLine(bytes.toString("utf8", 0, end));
  };
  const take = (): Buffer => {
    const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts, size);
    parts = []; size = 0;
    return bytes;
  };
  const keep = (piece: Buffer) => {
    if (discarding || piece.length === 0) return;
    // One byte of room for a "\r" that may precede the newline.
    if (size + piece.length > maxLineBytes + 1) { parts = []; size = 0; discarding = true; onOversize?.(); return; }
    parts.push(piece); size += piece.length;
  };

  return {
    push(chunk) {
      const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let from = 0;
      for (;;) {
        const at = data.indexOf(NEWLINE, from);
        if (at < 0) { keep(data.subarray(from)); return; }
        if (discarding) discarding = false;
        else {
          keep(data.subarray(from, at));
          if (discarding) discarding = false; // The newline ends the dropped line.
          else if (size > 0) deliver(take());
        }
        from = at + 1;
      }
    },
    end() {
      if (!discarding && size > 0) deliver(take());
      parts = []; size = 0; discarding = false;
    },
  };
}
