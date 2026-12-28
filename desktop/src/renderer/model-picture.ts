// The script of the hidden page main makes a picture's copy for the model in (src/main/model-picture.ts): base64 in and
// out, drawn small by the phone page's own shrink (longest side 2000 px; PNG only where transparency needs it).
import { shrink } from "../../web-remote/src/shrink";

async function shrinkPicture(base64: string, type: string): Promise<{ mime: string; base64: string }> {
  // Filled in a loop: `Uint8Array.from(text, fn)` takes gigabytes for a picture of some ten megabytes.
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  const blob = await shrink(new Blob([bytes], { type }));
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("unreadable"));
    reader.readAsDataURL(blob);
  });
  return { mime: blob.type, base64: url.slice(url.indexOf(",") + 1) };
}
(globalThis as unknown as { __botlingShrinkPicture: typeof shrinkPicture }).__botlingShrinkPicture = shrinkPicture;
