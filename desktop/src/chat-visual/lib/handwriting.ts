// Exact offline Unicode subsets. The bundled HarfBuzz reactor has no host imports.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";

interface Subsetter {
  memory: WebAssembly.Memory;
  _initialize(): void;
  malloc(size: number): number;
  free(ptr: number): void;
  hb_blob_create(data: number, length: number, mode: number, user: number, destroy: number): number;
  hb_blob_destroy(blob: number): void;
  hb_face_create(blob: number, index: number): number;
  hb_face_destroy(face: number): void;
  hb_face_reference_blob(face: number): number;
  hb_subset_input_create_or_fail(): number;
  hb_subset_input_destroy(input: number): void;
  hb_subset_input_unicode_set(input: number): number;
  hb_set_add(set: number, codepoint: number): void;
  hb_subset_or_fail(face: number, input: number): number;
  hb_blob_get_length(blob: number): number;
  hb_blob_get_data(blob: number, lengthPtr: number): number;
}

// Bundled worker: out/chat-visual/assets beside it. Source (tests): desktop/assets/chat-visual.
const assets = existsSync(join(__dirname, "assets")) ? join(__dirname, "assets") : join(__dirname, "../../../assets/chat-visual");
let subsetter: Subsetter | undefined;

function subsetFont(file: string, codepoints: number[]): string {
  if (!subsetter) {
    const wasm = new WebAssembly.Module(new Uint8Array(readFileSync(join(assets, "hb-subset.wasm"))));
    const instance = new WebAssembly.Instance(wasm);
    subsetter = instance.exports as unknown as Subsetter;
    subsetter._initialize();
  }
  const hb = subsetter;
  const bytes = brotliDecompressSync(readFileSync(join(assets, file + ".ttf.br")));
  const pointer = hb.malloc(bytes.length);
  if (!pointer) throw new Error("cannot allocate diagram font");
  let blob = 0, face = 0, input = 0, subset = 0, result = 0;
  try {
    new Uint8Array(hb.memory.buffer).set(bytes, pointer);
    // WRITABLE borrows our buffer until the face and blob are released.
    blob = hb.hb_blob_create(pointer, bytes.length, 2, 0, 0);
    face = hb.hb_face_create(blob, 0);
    input = hb.hb_subset_input_create_or_fail();
    if (!input) throw new Error("cannot allocate diagram font subset");
    const unicode = hb.hb_subset_input_unicode_set(input);
    for (const codepoint of codepoints) hb.hb_set_add(unicode, codepoint);
    subset = hb.hb_subset_or_fail(face, input);
    if (!subset) throw new Error("cannot subset diagram font");
    result = hb.hb_face_reference_blob(subset);
    const length = hb.hb_blob_get_length(result);
    if (!length) throw new Error("empty diagram font subset");
    const offset = hb.hb_blob_get_data(result, 0);
    return Buffer.from(hb.memory.buffer, offset, length).toString("base64");
  } finally {
    if (result) hb.hb_blob_destroy(result);
    if (subset) hb.hb_face_destroy(subset);
    if (input) hb.hb_subset_input_destroy(input);
    if (face) hb.hb_face_destroy(face);
    if (blob) hb.hb_blob_destroy(blob);
    hb.free(pointer);
  }
}

// Labels are escaped by the renderer; only their actual non-math lettering enters the cmap.
export function handwritingCss(svg: string): string {
  const letters = [...svg.matchAll(/\bdata-sk-label="([^"]*)"/g)].map(match => match[1]).join("")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, entity => {
      switch (entity) {
        case "&amp;": return "&";
        case "&lt;": return "<";
        case "&gt;": return ">";
        case "&quot;": return '"';
        default: return "'";
      }
    });
  const used = [...new Set([...letters].map(char => char.codePointAt(0)!))].sort((a, b) => a - b);
  const result: string[] = [];
  for (const [name, family, notice, points] of [
    ["kalam", "Report Kalam", "Kalam-OFL.txt", used.filter(point => point < 0x2e80)],
    ["wenkai", "Report WenKai", "WenKai-OFL.txt", used.filter(point => point >= 0x2e80)],
  ] as const) {
    if (!points.length) continue;
    const license = readFileSync(join(assets, notice), "utf8").replace(/\*\//g, "* /");
    result.push(`/*!\n${license}\n*/\n@font-face{font-family:"${family}";font-display:block;src:url(data:font/ttf;base64,${subsetFont(name, points)}) format("truetype")}`);
  }
  return result.join("\n");
}
