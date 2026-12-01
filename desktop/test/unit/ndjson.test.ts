// The shared newline-delimited JSON splitter: chunk boundaries, CRLF, multi-byte characters and the line cap (CS-10).
import { describe, expect, it } from "vitest";
import { ndjsonLines } from "../../src/core/agent/ndjson";

function splitter(maxLineBytes = 64) {
  const lines: string[] = [];
  let oversize = 0;
  const s = ndjsonLines({ maxLineBytes, onLine: line => lines.push(line), onOversize: () => { oversize++; } });
  return { s, lines, oversize: () => oversize };
}

describe("ndjsonLines", () => {
  it("delivers each line of one chunk and keeps the unfinished tail for the next chunk", () => {
    const { s, lines } = splitter();
    s.push('{"a":1}\n{"b":2}\n{"c"');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    s.push(':3}\n');
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("joins a line that arrives one byte at a time", () => {
    const { s, lines } = splitter();
    for (const byte of Buffer.from('{"k":"v"}\n')) s.push(Buffer.from([byte]));
    expect(lines).toEqual(['{"k":"v"}']);
  });

  it("strips CRLF and skips blank lines", () => {
    const { s, lines } = splitter();
    s.push('one\r\n\r\n\ntwo\r\n');
    s.push("three\r");
    s.push("\n");
    expect(lines).toEqual(["one", "two", "three"]);
  });

  it("decodes a multi-byte character split across chunks", () => {
    const { s, lines } = splitter();
    const bytes = Buffer.from('{"t":"你好🙂"}\n');
    for (let cut = 1; cut < bytes.length; cut++) {
      lines.length = 0;
      s.push(bytes.subarray(0, cut));
      s.push(bytes.subarray(cut));
      expect(lines).toEqual(['{"t":"你好🙂"}']);
    }
  });

  it("accepts a line exactly at the cap and drops one byte over, reported once", () => {
    const cap = 32;
    const { s, lines, oversize } = splitter(cap);
    s.push("a".repeat(cap) + "\n");
    expect(lines).toEqual(["a".repeat(cap)]);
    expect(oversize()).toBe(0);
    s.push("b".repeat(cap + 1) + "\n");
    expect(lines).toHaveLength(1);
    expect(oversize()).toBe(1);
  });

  it("applies the cap to the content, not to the CRLF", () => {
    const cap = 8;
    const { s, lines, oversize } = splitter(cap);
    s.push("a".repeat(cap) + "\r\n");
    expect(lines).toEqual(["a".repeat(cap)]);
    s.push("b".repeat(cap + 1) + "\r\n");
    expect(oversize()).toBe(1);
    expect(lines).toHaveLength(1);
  });

  it("counts bytes, not characters, for the cap", () => {
    const { s, lines, oversize } = splitter(6);
    s.push("你好\n"); // 6 bytes
    s.push("你好a\n"); // 7 bytes
    expect(lines).toEqual(["你好"]);
    expect(oversize()).toBe(1);
  });

  it("reports an over-cap line once even when it spans many chunks, and continues with the next line", () => {
    const { s, lines, oversize } = splitter(10);
    s.push("x".repeat(8));
    s.push("x".repeat(8));
    s.push("x".repeat(100));
    expect(oversize()).toBe(1); // Reported as soon as it is known to be over, without waiting for the newline.
    s.push("x".repeat(50) + "\nok\n");
    expect(oversize()).toBe(1);
    expect(lines).toEqual(["ok"]);
  });

  it("drops a huge schema-valid-looking line without buffering it, then reads the next", () => {
    const { s, lines, oversize } = splitter(4 * 1024 * 1024);
    const huge = JSON.stringify({ id: 2, result: { padding: "a".repeat(4 * 1024 * 1024) } });
    s.push(huge + "\n");
    s.push('{"id":3}\n');
    expect(oversize()).toBe(1);
    expect(lines).toEqual(['{"id":3}']);
  });

  it("end() delivers a final line without newline, and nothing for an over-cap or empty tail", () => {
    const a = splitter();
    a.s.push('{"last":true}');
    expect(a.lines).toEqual([]);
    a.s.end();
    expect(a.lines).toEqual(['{"last":true}']);
    const b = splitter(4);
    b.s.push("toolong");
    b.s.end();
    expect(b.lines).toEqual([]);
    expect(b.oversize()).toBe(1);
  });
});
