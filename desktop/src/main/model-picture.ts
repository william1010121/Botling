// Makes the model's copy of a picture as it is added (core/model-picture.ts says which file the engine is then handed).
// The file itself is left as it is and stays attached by its path. The decoding and drawing is Chromium's, in a page of
// its own that is never shown (src/renderer/model-picture.ts).
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { BrowserWindow, nativeImage } from "electron";
import { attachmentKind, imageMediaType } from "../core/attachments";
import { MODEL_PICTURE_BYTES, modelPictureCopy, readPicture, writeModelPicture, type ModelCopy } from "../core/model-picture";
import { errorText } from "../core/error-text";

/** The API refuses a picture with a side over this, however small its file. */
export const MODEL_PICTURE_SIDE = 8_000;
const SHRINK_TIMEOUT_MS = 20_000;

export interface PictureTools {
  shrink(data: Buffer, type: string): Promise<ModelCopy>;
  /** The longest side in pixels; 0 when not known. */
  side(data: Buffer): number;
}

/** Makes the copies the pictures among `paths` need. Never throws: a picture without its copy is named in the chat when
 * the message is sent (`Delivery.sayMissed`). */
export async function prepareModelPictures(paths: readonly string[], folder: string, tools: PictureTools, note: (line: string) => void): Promise<void> {
  for (const path of paths) {
    if (attachmentKind(path) !== "image") continue;
    try {
      const data = readPicture(path);
      if (!data) continue;
      const type = imageMediaType(path);
      if (type && data.length <= MODEL_PICTURE_BYTES && tools.side(data) <= MODEL_PICTURE_SIDE) continue;
      if (modelPictureCopy(data, folder)) continue;
      writeModelPicture(folder, data, await tools.shrink(data, type ?? (extname(path).toLowerCase() === ".bmp" ? "image/bmp" : "")));
    } catch (error) {
      // A file system error names the file: one line, whatever that name holds.
      note(`could not make a smaller copy of a picture: ${errorText(error).replace(/\p{Cc}/gu, " ")}`);
    }
  }
}

/** `script`: the built src/renderer/model-picture.ts. */
export function pictureTools(script: string): PictureTools {
  return {
    side(data) {
      const { width, height } = nativeImage.createFromBuffer(data).getSize();
      return Math.max(width, height);
    },
    async shrink(data, type) {
      const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: "model-picture" } });
      let timer: NodeJS.Timeout | undefined;
      try {
        const made = await Promise.race([
          (async () => {
            await window.loadURL("about:blank");
            await window.webContents.executeJavaScript(readFileSync(script, "utf8"));
            return window.webContents.executeJavaScript(`__botlingShrinkPicture(${JSON.stringify(data.toString("base64"))}, ${JSON.stringify(type)})`) as Promise<{ mime: ModelCopy["mime"]; base64: string }>;
          })(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), SHRINK_TIMEOUT_MS); }),
        ]);
        return { mime: made.mime, data: Buffer.from(made.base64, "base64") };
      } finally {
        clearTimeout(timer);
        window.destroy();
      }
    },
  };
}
