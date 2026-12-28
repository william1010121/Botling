// Remote v1 page (docs/remote-v1.md): a chosen picture made small on the phone before it is uploaded. Longest side 2000
// px, JPEG 0.85 aiming at 1.5 MiB or less (PNG only where transparency needs it), drawn the way the camera held it. The
// canvas writes a new file, so nothing of the original's EXIF (place, time, device) goes along. A format the browser
// cannot decode (HEIC outside Safari) is refused with `unreadable`.

export const MAX_SIDE = 2000;
export const TARGET_BYTES = 1.5 * 1024 * 1024;
export const LIMIT_BYTES = 2 * 1024 * 1024;
const THUMB_SIDE = 160;

export interface Prepared { mime: "image/jpeg" | "image/png"; data: ArrayBuffer; thumb: string; sha256: string }
export class PictureError extends Error {
  constructor(readonly why: "unreadable" | "too_large") { super(why); }
}

type Source = CanvasImageSource & { width: number; height: number };

async function decode(file: Blob): Promise<Source> {
  try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { /* try an <img> */ }
  // Some formats only an <img> reads; it too is drawn the way it was taken.
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new PictureError("unreadable"));
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { throw new PictureError("unreadable"); }
  if (!image.naturalWidth) throw new PictureError("unreadable");
  return Object.assign(image, { width: image.naturalWidth, height: image.naturalHeight });
}

function draw(source: Source, width: number, height: number, crop?: { x: number; y: number; side: number }): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d");
  if (!context) throw new PictureError("unreadable");
  context.imageSmoothingQuality = "high";
  if (crop) context.drawImage(source, crop.x, crop.y, crop.side, crop.side, 0, 0, canvas.width, canvas.height);
  else context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function seeThrough(canvas: HTMLCanvasElement): boolean {
  const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
  return false;
}

const encode = (canvas: HTMLCanvasElement, mime: string): Promise<Blob> =>
  new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new PictureError("unreadable")), mime, 0.85));

/** The picture made small (see the top), with the decoded original for what else is drawn from it. */
async function shrunk(file: Blob) {
  const source = await decode(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(source.width, source.height));
  let width = source.width * scale, height = source.height * scale;
  let canvas = draw(source, width, height);
  const transparent = file.type !== "image/jpeg" && seeThrough(canvas);
  const mime = transparent ? "image/png" as const : "image/jpeg" as const;
  let blob = await encode(canvas, mime);
  for (let round = 0; round < 3 && blob.size > TARGET_BYTES; round++) {
    const by = Math.sqrt(TARGET_BYTES / blob.size) * 0.9;
    width *= by;
    height *= by;
    canvas = draw(source, width, height);
    blob = await encode(canvas, mime);
  }
  if (blob.size > LIMIT_BYTES) throw new PictureError("too_large");
  return { source, mime, blob };
}

const release = (source: Source) => { if ("close" in source && typeof source.close === "function") source.close(); };

/** For the desktop (src/main/model-picture.ts, the composer's large paste): the small picture alone; its `type` is JPEG or PNG. */
export async function shrink(file: Blob): Promise<Blob> {
  const { source, blob } = await shrunk(file);
  release(source);
  return blob;
}

export async function prepare(file: Blob): Promise<Prepared> {
  const { source, mime, blob } = await shrunk(file);
  const side = Math.min(source.width, source.height);
  const thumbSide = Math.min(THUMB_SIDE, side);
  const thumb = draw(source, thumbSide, thumbSide, { x: (source.width - side) / 2, y: (source.height - side) / 2, side })
    .toDataURL(mime, 0.7);
  release(source);
  const data = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", data);
  return { mime, data, thumb, sha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") };
}
