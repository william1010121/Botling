import { parseStaticJson } from "../../desktop/builtin-plugins/botling.report/src/lib/plotly-figure";
import { inlineVisualFrame } from "./inline-visual-frame";

const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_ENTRIES = 200;
const MAX_HEIGHT = 12_000;

export function parseReportBlock(source: string): { ok: true; label: string } | { ok: false; reason: "json" | "shape" } {
  if (new TextEncoder().encode(source).length > MAX_SOURCE_BYTES) return { ok: false, reason: "shape" };
  let value: unknown;
  try { value = parseStaticJson(source); } catch { return { ok: false, reason: "json" }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "shape" };
  const block = value as Record<string, unknown>;
  // The offline block renderer needs one typed block with inline data. Image blocks request resources.
  if (typeof block.type !== "string" || block.type === "image" ||
      Object.values(block).some((field) => Array.isArray(field) && field.length > MAX_ENTRIES)) {
    return { ok: false, reason: "shape" };
  }
  return { ok: true, label: typeof block.title === "string" ? block.title.slice(0, 200) : "" };
}

export function reportBlockFrame(source: string, label: string): { frame: HTMLIFrameElement; ready: Promise<void> } {
  const frame = inlineVisualFrame("block.html");
  frame.className = "md-report-frame";
  frame.title = label;
  const { port1, port2 } = new MessageChannel();
  const ready = new Promise<void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      port1.close();
      port2.close();
      frame.remove();
      reject(new Error("Report block could not be drawn"));
    };
    const timer = setTimeout(fail, 10_000);
    port1.onmessage = ({ data }) => {
      if (typeof data !== "number" || !Number.isInteger(data) || data < 1 || data > MAX_HEIGHT) {
        fail();
        return;
      }
      clearTimeout(timer);
      frame.height = String(data);
      resolve();
    };
    frame.addEventListener("load", () => {
      const target = frame.contentWindow;
      if (!target) { fail(); return; }
      target.postMessage(source, "*", [port2]);
    }, { once: true });
  });
  return { frame, ready };
}
