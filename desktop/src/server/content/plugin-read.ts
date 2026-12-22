// Botling 3 plugin `content.read(ref, offset, length)` and `content.fetch(storageDir, ref)` on this server
// (single-machine: reads up to 4 MiB or fetches up to 500 MiB of a chat-referenced content item by reference from
// this server's `ContentService`). A reference names a line's source file (source.ts): both read the file as it is now.
import { randomBytes } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { goneReason, serveContentFile } from "./serve-file";
import type { EntryRef, MessageOf } from "../../protocol";
import type { ContentService } from "./service";

export const PLUGIN_READ_MAX_BYTES = 4 * 1024 * 1024;
export const PLUGIN_FETCH_MAX_BYTES = 500 * 1024 * 1024;
const CONTENT_ID_RE = /^sha256:([0-9a-f]{64})$/;
const COPY_CHUNK_BYTES = 1024 * 1024;

type ContentFailureReason = "denied" | "changed" | "deleted" | "corrupt" | "offline" | "too-large";

export interface PluginContentRef {
  owner: string;
  id: string;
  entry: EntryRef;
}

export interface PluginContentReadOptions {
  serverId: string;
  service: Pick<ContentService, "open">;
}

function messageForFailure(reason: ContentFailureReason): string {
  switch (reason) {
    case "denied":
      return "That content is not referenced there.";
    case "changed":
    case "deleted":
      return "That file changed or is no longer there.";
    case "corrupt":
      return "That file arrived damaged.";
    case "offline":
    case "too-large":
      return "The machine that has this file is not reachable.";
  }
}

function failureFromResponse(response: Response): string {
  const reason = goneReason(response);
  if (reason) return messageForFailure(reason);
  if (response.status === 404) return messageForFailure("deleted");
  return messageForFailure("offline");
}

const sameSig = (a: { size: bigint; mtimeNs: bigint; ino: bigint }, b: MessageOf<"content.file">["sig"]) =>
  Number(a.size) === b.size && String(a.mtimeNs) === b.mtimeNs && String(a.ino) === b.ino;

/**
 * Copies the file the server named to `partial` (created, never replaced) through one descriptor opened without
 * following a link, only when it is the file the server checked (same signature) and only when it still has that
 * signature after the copy: a file rewritten while it is copied is refused, never half old and half new.
 * `onChunk` (tests only) runs after each chunk is written, with the bytes copied so far.
 */
export async function copyChecked(
  file: MessageOf<"content.file">,
  partial: string,
  onChunk?: (copied: number) => void | Promise<void>,
): Promise<void> {
  const changed = () => new Error(messageForFailure("changed"));
  let source: FileHandle;
  try { source = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { throw changed(); }
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || !sameSig(before, file.sig)) throw changed();
    const out = await open(partial, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let at = 0;
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, at);
        if (bytesRead === 0) break;
        // writeFile continues at the current position and writes all of the chunk or throws; write() may take part of it.
        await out.writeFile(buffer.subarray(0, bytesRead));
        at += bytesRead;
        await onChunk?.(at);
      }
      // Kept though the signature check below also catches it (size is part of the signature; mutant p3 is equivalent).
      if (at !== file.sig.size) throw changed();
    } finally {
      await out.close();
    }
    if (!sameSig(await source.stat({ bigint: true }), file.sig)) throw changed();
  } finally {
    await source.close();
  }
}

export class PluginContentRead {
  private readonly destLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: PluginContentReadOptions) {}

  private async withDestLock<T>(dest: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.destLocks.get(dest) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const chain = prior.then(() => next);
    this.destLocks.set(dest, chain);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.destLocks.get(dest) === chain) this.destLocks.delete(dest);
    }
  }

  private async openLocal(ref: PluginContentRef, req: string): Promise<MessageOf<"content.file">> {
    const opened = await this.options.service.open(
      {
        t: "content.open",
        req,
        owner: ref.owner,
        id: ref.id as MessageOf<"content.open">["id"],
        variant: "original",
        entry: ref.entry,
      },
      { remote: true },
    );
    if (opened.t === "content.gone") throw new Error(messageForFailure(opened.reason));
    return opened;
  }

  async read(ref: PluginContentRef, offset: number, length: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("Offset must be a non-negative integer.");
    }
    if (!Number.isSafeInteger(length) || length < 0 || length > PLUGIN_READ_MAX_BYTES) {
      throw new Error("Length must be an integer between 0 and 4 MiB.");
    }
    if (ref.owner !== this.options.serverId) {
      throw new Error(messageForFailure("offline"));
    }

    const request =
      length === 0
        ? new Request("http://local/", { method: "HEAD" })
        : (() => {
            const rangeEnd = offset + length - 1;
            const range = Number.isSafeInteger(rangeEnd) ? `bytes=${offset}-${rangeEnd}` : `bytes=${offset}-`;
            return new Request("http://local/", { headers: { Range: range } });
          })();

    const opened = await this.openLocal(ref, "plugin-read");
    const response = await serveContentFile(opened, request);
    if (response.status !== 200 && response.status !== 206 && response.status !== 416) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(failureFromResponse(response));
    }

    if (response.status === 416 || length === 0) {
      await response.body?.cancel().catch(() => undefined);
      return new Uint8Array(0);
    }

    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new Error(messageForFailure("deleted"));
    }
  }

  /**
   * The file as it is now, copied to `<storageDir>/content/<id>` (replaced at each call: a reference names a file that
   * may be rewritten, so an earlier copy is never taken for it).
   */
  async fetch(storageDir: string, ref: PluginContentRef): Promise<string> {
    if (!CONTENT_ID_RE.test(ref.id)) throw new Error(messageForFailure("denied"));
    if (ref.owner !== this.options.serverId) {
      throw new Error(messageForFailure("offline"));
    }
    if (!storageDir) throw new Error(messageForFailure("denied"));
    const contentDir = resolve(storageDir, "content");
    const dest = resolve(contentDir, ref.id);
    if (dirname(dest) !== contentDir) throw new Error(messageForFailure("denied"));

    const opened = await this.openLocal(ref, "plugin-fetch");
    if (opened.sig.size > PLUGIN_FETCH_MAX_BYTES) {
      throw new Error("That file is larger than 500 MB; read it in parts with content.read.");
    }

    return this.withDestLock(dest, async () => {
      mkdirSync(contentDir, { recursive: true });
      const partial = `${dest}.${randomBytes(8).toString("hex")}.partial`;
      try {
        await copyChecked(opened, partial);
        await rename(partial, dest);
        return dest;
      } catch (error) {
        await rm(partial, { force: true }).catch(() => undefined);
        throw error;
      }
    });
  }
}
