// Makes the model's copy of a picture as it is added (core/model-picture.ts says which file the engine is then handed).
// The file itself is left as it is and stays attached by its path. The decoding and drawing is Chromium's, in a page of
// its own that is never shown (src/renderer/model-picture.ts).
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { BrowserWindow, dialog, nativeImage, session } from "electron";
import { attachmentKind, imageMediaType } from "../core/attachments";
import { MODEL_PICTURE_BYTES, modelPictureCopy, modelPictureFolder, pruneModelPictures, readPicture, writeModelPicture, type ModelCopy } from "../core/model-picture";
import { errorText } from "../core/error-text";
import { WELCOME_MODEL_PICTURES } from "../protocol/messages";

/** The API refuses a picture with a side over this, however small its file. */
export const MODEL_PICTURE_SIDE = 8_000;
const SHRINK_TIMEOUT_MS = 20_000;
/** The hidden page's own scheme (main.ts registers it): its page, and the picture it is to shrink, which it fetches.
 * The bytes are never put in a script's source: for a large picture that took most of the time. */
export const PICTURE_SCHEME = { scheme: "botling-picture", privileges: { standard: true, secure: true, supportFetchAPI: true } };
const PARTITION = "model-picture";
const PAGE = `${PICTURE_SCHEME.scheme}://shrink/`;

export interface PictureTools {
  shrink(data: Buffer, type: string): Promise<ModelCopy>;
  /** The longest side in pixels; 0 when not known. */
  side(data: Buffer): number;
}

/** Makes the copies the pictures among `paths` need, and deletes old ones. True when a picture needs one. Never throws: a
 * picture without its copy is named in the chat when the message is sent (`Delivery.sayMissed`). */
export async function prepareModelPictures(paths: readonly string[], folder: string, tools: PictureTools, note: (line: string) => void): Promise<boolean> {
  let needed = false;
  for (const path of paths) {
    if (attachmentKind(path) !== "image") continue;
    try {
      const data = readPicture(path);
      if (!data) continue;
      const type = imageMediaType(path);
      if (type && data.length <= MODEL_PICTURE_BYTES && tools.side(data) <= MODEL_PICTURE_SIDE) continue;
      needed = true;
      if (modelPictureCopy(data, folder)) continue;
      writeModelPicture(folder, data, await tools.shrink(data, type ?? (extname(path).toLowerCase() === ".bmp" ? "image/bmp" : "")));
    } catch (error) {
      // A file system error names the file: one line, whatever that name holds.
      note(`could not make a smaller copy of a picture: ${errorText(error).replace(/\p{Cc}/gu, " ")}`);
    }
  }
  pruneModelPictures(folder);
  return needed;
}

/**
 * The window's `preparePictures`: one call after another, in the order asked, so one hidden page is open at a time and
 * files dropped together are attached in their order. `copyNeeded` hears of a call whose pictures need a copy.
 */
export function picturePreparer(folder: string, tools: PictureTools, note: (line: string) => void, copyNeeded: () => void) {
  let last: Promise<unknown> = Promise.resolve();
  return (paths: readonly string[]): Promise<void> => {
    const next = last.then(async () => { if (await prepareModelPictures(paths, folder, tools, note)) copyNeeded(); });
    last = next.catch(() => {});
    return next;
  };
}

/** A botlingd from before these copies hands the model nothing for such a picture, and cannot say so itself. It is
 * replaced once nothing is at work, or by the user's press (old-server.ts). */
export const OLD_SERVICE_PICTURE = {
  en: {
    message: "The bot may not see this picture",
    detail: "Botling's background service is still an older version. It is replaced once running work is done, "
      + "or when you press Restart in the sidebar. Then add the picture again.",
  },
  "zh-Hant": { message: "bot 可能看不到這張圖片", detail: "Botling 的背景服務還是舊版。工作做完後它會自動換新，也可以按側邊欄的「重啟更新」。換好後請把圖片再加一次。" },
};

/** Says so in the app's language, once however many pictures there are. `views`: the attached server's `welcome.views`. */
export function oldServicePictureWarning(
  views: () => Readonly<Record<string, unknown>> | null, language: () => "en" | "zh-Hant",
  show: (words: { message: string; detail: string }) => Promise<unknown>,
) {
  let showing = false;
  return () => {
    const attached = views();
    if (showing || !attached || attached[WELCOME_MODEL_PICTURES] === 1) return;
    showing = true;
    void show(OLD_SERVICE_PICTURE[language()]).catch(() => {}).finally(() => { showing = false; });
  };
}

/** main.ts's `preparePictures`: a large picture's copy is made before the core hears of the picture. `script`: see `pictureTools`. */
export function windowPictures(
  script: string, core: { paths: { serverDir: string }; views: Readonly<Record<string, unknown>> | null },
  note: (line: string) => void, language: () => "en" | "zh-Hant",
) {
  return picturePreparer(modelPictureFolder(core.paths.serverDir), pictureTools(script), note, oldServicePictureWarning(() => core.views, language, (words) => {
    const owner = BrowserWindow.getFocusedWindow(), box = { type: "warning" as const, buttons: ["OK"], ...words };
    return owner ? dialog.showMessageBox(owner, box) : dialog.showMessageBox(box);
  }));
}

/** `script`: the built src/renderer/model-picture.ts. */
export function pictureTools(script: string): PictureTools {
  /** The picture of the shrink under way (one at a time: `picturePreparer`). */
  let current: Buffer | null = null;
  /** Served on the hidden page's partition only, never to another page of the app. */
  const serve = () => {
    const { protocol } = session.fromPartition(PARTITION);
    if (protocol.isProtocolHandled(PICTURE_SCHEME.scheme)) return;
    protocol.handle(PICTURE_SCHEME.scheme, (request) => {
      if (request.url === PAGE) return new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
      if (request.url === `${PAGE}picture` && current) return new Response(current as Uint8Array<ArrayBuffer>);
      return new Response("Not found", { status: 404 });
    });
  };
  return {
    side(data) {
      const { width, height } = nativeImage.createFromBuffer(data).getSize();
      return Math.max(width, height);
    },
    async shrink(data, type) {
      serve();
      const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: PARTITION } });
      let timer: NodeJS.Timeout | undefined;
      try {
        current = data;
        const made = await Promise.race([
          (async () => {
            await window.loadURL(PAGE);
            await window.webContents.executeJavaScript(readFileSync(script, "utf8"));
            return window.webContents.executeJavaScript(`__botlingShrinkPicture(${JSON.stringify(type)})`) as Promise<{ mime: ModelCopy["mime"]; base64: string }>;
          })(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), SHRINK_TIMEOUT_MS); }),
        ]);
        return { mime: made.mime, data: Buffer.from(made.base64, "base64") };
      } finally {
        clearTimeout(timer);
        current = null;
        window.destroy();
      }
    },
  };
}
