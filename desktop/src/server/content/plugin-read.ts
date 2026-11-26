// Botling 3 plugin `content.read(ref, offset, length)` and `content.fetch(storageDir, ref)` on this server
// (single-machine: reads up to 4 MiB or fetches up to 500 MiB of a chat-referenced content item by reference from
// this server's `ContentService`).
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { copyFile, lstat, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { serveContentFile } from "../../main-v3/content-protocol";
import type { EntryRef, MessageOf } from "../../protocol";
import { pinFile, type PinOptions } from "./pin";
import type { ContentService } from "./service";

export const PLUGIN_READ_MAX_BYTES = 4 * 1024 * 1024;
export const PLUGIN_FETCH_MAX_BYTES = 500 * 1024 * 1024;
const CONTENT_ID_RE = /^sha256:([0-9a-f]{64})$/;

type ContentFailureReason = "denied" | "changed" | "deleted" | "corrupt" | "offline" | "too-large";

export interface PluginContentRef {
  owner: string;
  id: string;
  entry: EntryRef;
}

export interface PluginContentReadOptions {
  serverId: string;
  service: Pick<ContentService, "open" | "markChanged">;
  /** Tests: force a pin kind in `fetch` (for exercising the `copyFile` fallback when `pinFile` answers `path`). */
  pin?: PinOptions;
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
  const header = response.headers.get("x-botling-content")?.trim() ?? "";
  if (response.status === 502 || header === "refused; reason=chunk-hash") {
    return messageForFailure("corrupt");
  }
  const gone = /^gone;s*reason=(changed|deleted|denied|offline|too-large)$/.exec(header);
  if (gone) return messageForFailure(gone[1] as ContentFailureReason);
  if (response.status === 404) return messageForFailure("deleted");
  return messageForFailure("offline");
}

function mapStreamError(error: unknown): Error {
  if (error instanceof Error && error.name === "ContentChangedError") return new Error(messageForFailure("changed"));
  return new Error(messageForFailure("deleted"));
}

async function fileMatchesHash(path: string, expectedSize: number, expectedHex: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size !== expectedSize) return false;
    const digest = await new Promise<string>((resolveHash, rejectHash) => {
      const hash = createHash("sha256");
      const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", rejectHash);
      stream.on("end", () => resolveHash(hash.digest("hex")));
    });
    return digest === expectedHex;
  } catch {
    return false;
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
    const response = await serveContentFile(opened, request, {
      onChanged: () => {
        void this.options.service.markChanged(opened.id).catch(() => undefined);
      },
    });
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
    } catch (error) {
      throw mapStreamError(error);
    }
  }

  async fetch(storageDir: string, ref: PluginContentRef): Promise<string> {
    const idMatch = CONTENT_ID_RE.exec(ref.id);
    if (!idMatch) throw new Error(messageForFailure("denied"));
    const expectedHex = idMatch[1]!;
    if (ref.owner !== this.options.serverId) {
      throw new Error(messageForFailure("offline"));
    }
    if (!storageDir) throw new Error(messageForFailure("denied"));
    const contentDir = resolve(storageDir, "content");
    const dest = resolve(contentDir, ref.id);
    if (dirname(dest) !== contentDir) throw new Error(messageForFailure("denied"));

    const opened = await this.openLocal(ref, "plugin-fetch");
    const size = opened.sig.size;
    if (size > PLUGIN_FETCH_MAX_BYTES) {
      throw new Error("That file is larger than 500 MB; read it in parts with content.read.");
    }

    return this.withDestLock(dest, async () => {
      if (await fileMatchesHash(dest, size, expectedHex)) return dest;
      mkdirSync(contentDir, { recursive: true });

      const failLocal = (error: unknown): never => {
        if (opened.pin === "path") {
          void this.options.service.markChanged(opened.id).catch(() => undefined);
          throw new Error(messageForFailure("changed"));
        }
        if (error instanceof Error && error.message === messageForFailure("deleted")) throw error;
        throw new Error(messageForFailure("deleted"));
      };

      let pinned;
      try {
        pinned = await pinFile(opened.path, contentDir, this.options.pin);
      } catch (error) {
        return failLocal(error);
      }

      if (pinned.pin === "clone" || pinned.pin === "copy") {
        try {
          if (!(await fileMatchesHash(pinned.file, size, expectedHex))) {
            await rm(pinned.file, { force: true }).catch(() => undefined);
            return failLocal(new Error("hash mismatch"));
          }
          await rename(pinned.file, dest);
          return dest;
        } catch (error) {
          await rm(pinned.file, { force: true }).catch(() => undefined);
          throw error;
        }
      }

      const partial = `${dest}.partial`;
      try {
        await copyFile(opened.path, partial);
        if (!(await fileMatchesHash(partial, size, expectedHex))) {
          await rm(partial, { force: true }).catch(() => undefined);
          return failLocal(new Error("hash mismatch"));
        }
        await rename(partial, dest);
        return dest;
      } catch (error) {
        await rm(partial, { force: true }).catch(() => undefined);
        return failLocal(error);
      }
    });
  }
}
