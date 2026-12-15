import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PREVIEW_CSP } from "../../src/contract/preview-policy";
import type { MessageOf } from "../../src/protocol";
import { statSig } from "../../src/server/content";
import { previewResponse, serveContentFile } from "../../src/server/content/serve-file";

const content = "0123456789";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "botling-server-boundary-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fileOf(path: string, pin: MessageOf<"content.file">["pin"]): MessageOf<"content.file"> {
  return { t: "content.file", req: "r", id: "sha256:" + "0".repeat(64), path, type: "text/plain", pin, sig: statSig(path) };
}

function linkedFile() {
  const target = join(dir, "target.txt");
  const link = join(dir, "link.txt");
  writeFileSync(target, content);
  symlinkSync(target, link);
  return { target, link };
}

const head = () => new Request("x:", { method: "HEAD" });

describe.skipIf(process.platform === "win32")("POSIX symlink handling", () => {
  it("answers 410 changed when a line's source path is now a symlink to the signed file", async () => {
    const { target, link } = linkedFile();
    const response = await serveContentFile({ ...fileOf(target, "path"), path: link }, head());
    expect(response.status).toBe(410);
    expect(response.headers.get("x-botling-content")).toBe("gone; reason=changed");
  });

  it("only follows a preview symlink when the caller opts in", async () => {
    const { link } = linkedFile();
    await expect(previewResponse(link, head(), { follow: false })).rejects.toMatchObject({ code: "ELOOP" });
    const response = await previewResponse(link, new Request("x:"), { follow: true });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(content);
  });

  it("refuses a symlink whatever pin an older server names, even when its target matches the signature", async () => {
    const { target, link } = linkedFile();
    for (const pin of ["clone", "copy", "path"] as const) {
      const response = await serveContentFile({ ...fileOf(target, pin), path: link }, new Request("x:"));
      expect(response.status, pin).toBe(410);
      expect(await response.text(), pin).not.toContain(content);
    }
  });
});

it("refuses directories as content or previews", async () => {
  const path = join(dir, "folder");
  mkdirSync(path);
  expect((await serveContentFile(fileOf(path, "copy"), head())).status).toBe(410);
  expect((await serveContentFile(fileOf(path, "path"), head())).status).toBe(410);
  expect((await previewResponse(path, head(), { follow: false })).status).toBe(404);
});

it("serves previews and content files with the default CSP, nosniff and no-store", async () => {
  expect(PREVIEW_CSP).toContain("sandbox allow-scripts");
  expect(PREVIEW_CSP).not.toContain("allow-same-origin");

  const path = join(dir, "page.html");
  writeFileSync(path, "<p>preview</p>");
  const preview = await previewResponse(path, head());
  const copy = await serveContentFile(fileOf(path, "copy"), head());
  for (const response of [preview, copy]) {
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});

it("returns the exact range status, headers and bytes for content files", async () => {
  const path = join(dir, "range.txt");
  writeFileSync(path, content);
  const cases = [
    { range: undefined, status: 200, contentRange: null, length: "10", body: content },
    { range: "bytes=0-4", status: 206, contentRange: "bytes 0-4/10", length: "5", body: "01234" },
    { range: "bytes=5-100", status: 206, contentRange: "bytes 5-9/10", length: "5", body: "56789" },
    { range: "bytes=9-9", status: 206, contentRange: "bytes 9-9/10", length: "1", body: "9" },
    { range: "bytes=-3", status: 206, contentRange: "bytes 7-9/10", length: "3", body: "789" },
    { range: "bytes=10-", status: 416, contentRange: "bytes */10", length: "0", body: null },
    { range: "bytes=5-4", status: 416, contentRange: "bytes */10", length: "0", body: null },
  ];
  for (const file of [fileOf(path, "copy"), fileOf(path, "path")]) {
    for (const entry of cases) {
      const request = new Request("x:", { headers: entry.range ? { range: entry.range } : undefined });
      const response = await serveContentFile(file, request);
      const body = response.body === null ? null : await response.text();
      const label = `${file.pin} ${entry.range ?? "without a Range header"}`;
      expect(response.status, label).toBe(entry.status);
      expect(response.headers.get("content-range"), label).toBe(entry.contentRange);
      expect(response.headers.get("content-length"), label).toBe(entry.length);
      expect(body, label).toBe(entry.body);
    }
  }
});
