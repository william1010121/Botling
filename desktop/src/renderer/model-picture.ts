// The script of the hidden page main makes a picture's copy for the model in (src/main/model-picture.ts): the picture is
// fetched from that page's own address, drawn small by the phone page's own shrink (longest side 2000 px; PNG only where
// transparency needs it) and handed back as base64.
import { shrink } from "../../web-remote/src/shrink";

async function shrinkPicture(type: string): Promise<{ mime: string; base64: string }> {
  const response = await fetch("picture");
  if (!response.ok) throw new Error("unreadable");
  const blob = await shrink(new Blob([await response.arrayBuffer()], { type }));
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("unreadable"));
    reader.readAsDataURL(blob);
  });
  return { mime: blob.type, base64: url.slice(url.indexOf(",") + 1) };
}
(globalThis as unknown as { __botlingShrinkPicture: typeof shrinkPicture }).__botlingShrinkPicture = shrinkPicture;
