import { isChatDiagram, isDiagramSource, type ChatDiagram } from "../../desktop/src/contract/chat-diagram";
import { parseStaticJson } from "../../desktop/builtin-plugins/botling.report/src/lib/plotly-figure";
import { inlineVisualFrame } from "./inline-visual-frame";

const MAX_ENTRIES = 200;
const MAX_HEIGHT = 12_000;

export function parseReportBlock(source: string): { ok: true; label: string } | { ok: false; reason: "json" | "shape" } {
  if (!source) return { ok: false, reason: "json" };
  if (!isDiagramSource(source)) return { ok: false, reason: "shape" };
  let value: unknown;
  try { value = parseStaticJson(source); } catch { return { ok: false, reason: "json" }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "shape" };
  const block = value as Record<string, unknown>;
  // The offline block renderer needs one typed block with inline data. Image blocks request resources.
  if ((typeof block.type !== "string" && !diagramKind(block)) || block.type === "image" ||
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function diagramKind(block: Record<string, unknown>): "flowchart" | "sequence" | undefined {
  const kind = block.type ?? block.kind;
  if (kind === "sequence" || (kind === undefined && Array.isArray(block.actors))) return "sequence";
  if (kind === "flowchart" || kind === "flow" || (kind === undefined && Array.isArray(block.nodes))) return "flowchart";
}

export interface DiagramBlock {
  source: string;
  title: string;
  note: string;
  legacy: boolean;
}

export function parseDiagramBlock(source: string, historical = false): DiagramBlock | undefined {
  if (!isDiagramSource(source)) return;
  try {
    let value = parseStaticJson(source);
    if (historical) {
      const outer = record(value);
      if (!outer?.type && typeof outer?.output === "string") value = parseStaticJson(outer.output);
      if (Array.isArray(value) && value.length === 1) value = value[0];
      const wrapped = record(value);
      if (!wrapped?.type && record(wrapped?.block)) value = wrapped?.block;
    }
    const block = record(value);
    if (!block || !diagramKind(block)) return;
    const field = (value: unknown) => typeof value === "string" ? value.slice(0, 200) : "";
    // The old renderer can display additional legacy-only strings and lengths. Only fall
    // back for fences it understands without dropping explicit new layout instructions.
    const legacy = ["flow", "flowchart", "sequence"].some(type => type === block.type) &&
      !["direction", "layout", "gridGap", "regions", "legend", "minNodeWidth", "messages"].some(key => Object.hasOwn(block, key)) &&
      ![block.nodes, block.edges].some(entries => Array.isArray(entries) &&
        entries.some(entry => {
          const item = record(entry);
          return item && ["at", "route", "via", "labelAt", "shape", "text", "group", "dashed"].some(key => Object.hasOwn(item, key));
        }));
    return { source: historical ? JSON.stringify(block) : source, title: field(block.title), note: field(block.note), legacy };
  } catch { return undefined; }
}

type DiagramRenderer = (source: string) => Promise<ChatDiagram | null>;
type DiagramQueue = {
  render: DiagramRenderer;
  tail: Promise<unknown>;
  pending: Map<string, Promise<ChatDiagram | null>>;
  cache: Map<string, ChatDiagram>;
};
let diagramQueue: DiagramQueue | undefined;

export function setDiagramRenderer(renderer: DiagramRenderer | undefined): void {
  diagramQueue = renderer && { render: renderer, tail: Promise.resolve(), pending: new Map(), cache: new Map() };
}

export function drawDiagram(source: string): Promise<ChatDiagram | null> {
  const queue = diagramQueue;
  if (!queue) return Promise.resolve(null);
  const cached = queue.cache.get(source);
  if (cached) return Promise.resolve(cached);
  const pending = queue.pending.get(source);
  if (pending) return pending;
  const job = queue.tail.then(async () => {
    try {
      if (queue !== diagramQueue) return null;
      const result = await queue.render(source);
      if (queue !== diagramQueue || !isChatDiagram(result)) return null;
      queue.cache.set(source, result);
      if (queue.cache.size > 12) {
        const oldest = queue.cache.keys().next().value;
        if (oldest !== undefined) queue.cache.delete(oldest);
      }
      return result;
    } catch {
      return null;
    } finally {
      queue.pending.delete(source);
    }
  });
  queue.tail = job;
  queue.pending.set(source, job);
  return job;
}
