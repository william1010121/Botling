export const CHAT_DIAGRAM_CHANNEL = "botling:chat-diagram";
export const MAX_DIAGRAM_BYTES = 128 * 1024;
export const MAX_DIAGRAM_SVG_BYTES = 1024 * 1024;

export function isChatDiagramId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
}

export interface ChatDiagram {
  svg: string;
  ariaLabel: string;
}

export function isDiagramSource(source: unknown): source is string {
  return typeof source === "string" && source.length > 0 && source.length <= MAX_DIAGRAM_BYTES &&
    new TextEncoder().encode(source).length <= MAX_DIAGRAM_BYTES;
}

export function isChatDiagram(value: unknown): value is ChatDiagram {
  return !!value && typeof value === "object" && "svg" in value && "ariaLabel" in value &&
    typeof value.svg === "string" && value.svg.startsWith("<svg ") && value.svg.length <= MAX_DIAGRAM_SVG_BYTES &&
    new TextEncoder().encode(value.svg).length <= MAX_DIAGRAM_SVG_BYTES &&
    typeof value.ariaLabel === "string" && value.ariaLabel.length <= 5_000;
}
