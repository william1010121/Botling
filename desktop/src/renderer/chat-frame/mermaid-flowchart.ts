import type { ELK, ElkExtendedEdge, ElkNode } from "elkjs/lib/elk.bundled.js";

const directions = new Map([
  ["TD", "DOWN"], ["TB", "DOWN"], ["BT", "UP"], ["LR", "RIGHT"], ["RL", "LEFT"],
]);
const nodeToken = /^([A-Za-z_][\w-]{0,63}?)(?:\["([^"]+)"\])?(?=\s*(?:-->|$))/;
const groupLine = /^subgraph\s+([A-Za-z_][\w-]{0,63})\s*\["([^"]+)"\]$/;
const lineHeight = 20;
const fontSize = 14;
const svgNamespace = "http://www.w3.org/2000/svg";

type Group = { label: string; direction?: string };
type Node = { lines: string[]; group?: string };
type Link = { from: string; to: string; group?: string };

function parseFlowchart(source: string) {
  if (source.length > 16_384) return;
  const lines = source.trim().split(/\r?\n/);
  const header = /^(?:flowchart|graph)\s+(\w+)$/.exec(lines.shift()?.trim() ?? "");
  const direction = directions.get(header?.[1] ?? "");
  if (!direction) return;

  const groups = new Map<string, Group>();
  const nodes = new Map<string, Node>();
  const links: Link[] = [];
  let groupId: string | undefined;
  for (const raw of lines) {
    let line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const group = groupLine.exec(line);
    if (group?.[1] && group[2]) {
      if (groupId || groups.has(group[1]) || nodes.has(group[1]) || groups.size >= 8 || group[2].length > 120) return;
      groupId = group[1];
      groups.set(groupId, { label: group[2] });
      continue;
    }
    if (line === "end") {
      if (!groupId) return;
      groupId = undefined;
      continue;
    }
    const local = /^direction\s+(\w+)$/.exec(line);
    if (local) {
      const group = groupId && groups.get(groupId);
      const axis = directions.get(local[1] ?? "");
      if (!group || !axis || group.direction) return;
      group.direction = axis;
      continue;
    }
    let from: string | undefined;
    for (;;) {
      const token = nodeToken.exec(line);
      const id = token?.[1], label = token?.[2];
      if (!token || !id) return;
      const rest = line.slice(token[0].length).trimStart();
      if (label || (!from && !rest && !nodes.has(id))) {
        if (groups.has(id) || (label?.length ?? 0) > 320) return;
        const rows = (label ?? id).split(/<br\s*\/?>/i);
        if (rows.length > 10) return;
        nodes.set(id, { lines: rows, group: groupId ?? nodes.get(id)?.group });
      }
      if (from) {
        if (links.length >= 128) return;
        links.push({ from, to: id, group: groupId });
      }
      from = id;
      if (!rest) break;
      line = rest.slice(3).trimStart();
    }
  }
  if (groupId) return;
  for (const link of links) {
    for (const id of [link.from, link.to]) {
      if (!groups.has(id) && !nodes.has(id)) nodes.set(id, { lines: [id], group: link.group });
    }
  }
  if (!nodes.size || nodes.size > 64) return;
  return { direction, groups, nodes, links };
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const element = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, String(value));
  return element;
}

function labelWidth(lines: string[]): number {
  // Full-width glyphs consume an em. Leave padding for proportional Latin text.
  return Math.max(...lines.map(line => [...line].reduce((width, char) => width + (/^[ -~]$/.test(char) ? 8 : 14), 0)));
}

function label(lines: string[], x: number, y: number): SVGTextElement {
  const text = svg("text", { "text-anchor": "middle", "font-size": fontSize, fill: "var(--text)" });
  lines.forEach((line, index) => {
    const span = svg("tspan", { x, y: y + index * lineHeight });
    span.textContent = line;
    text.append(span);
  });
  return text;
}

let layoutEngine: Promise<ELK> | undefined;
let markerSequence = 0;

/** Draw the saved chat flowchart subset offline. Unrecognized statements leave the original fence visible. */
export async function renderMermaidFlowchart(source: string, container: HTMLElement): Promise<void> {
  const parsed = parseFlowchart(source);
  if (!parsed) return;
  const { direction, nodes, groups, links } = parsed;
  const layoutId = (id: string) => `item:${id}`;
  const children: ElkNode[] = [];
  const groupBoxes = new Map<string, ElkNode>();
  for (const [id, group] of groups) {
    const box: ElkNode = { id: layoutId(id), children: [], layoutOptions: {
      "elk.direction": group.direction ?? direction,
      "elk.padding": "[top=38,left=16,bottom=16,right=16]",
      "elk.nodeSize.constraints": "[MINIMUM_SIZE]",
      "elk.nodeSize.minimum": `(${labelWidth([group.label]) + 32}, 64)`,
    } };
    groupBoxes.set(id, box);
    children.push(box);
  }
  for (const [id, node] of nodes) {
    const box = { id: layoutId(id), width: Math.max(80, labelWidth(node.lines) + 32), height: node.lines.length * lineHeight + 16 };
    const siblings = node.group ? groupBoxes.get(node.group)?.children : children;
    siblings?.push(box);
  }
  if ([...groupBoxes.values()].some(group => !group.children?.length)) return;

  const edges: ElkExtendedEdge[] = links.map(({ from, to }, index) => ({
    id: `edge:${index}`, sources: [layoutId(from)], targets: [layoutId(to)],
  }));
  layoutEngine ??= import("elkjs/lib/elk.bundled.js").then(({ default: ELK }) => new ELK({ algorithms: ["layered"] }));
  const engine = await layoutEngine;
  const layout = await engine.layout<ElkNode>({ id: "root", children, edges, layoutOptions: {
    "elk.algorithm": "layered", "elk.direction": direction, "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.edgeRouting": "ORTHOGONAL", "elk.layered.spacing.nodeNodeBetweenLayers": "36",
  } });
  const { width, height } = layout;
  if (!width || !height) return;
  const image = svg("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "data-mermaid-flowchart": "" });
  const title = svg("title", {});
  title.textContent = [...groups.values()].map(group => group.label).join(" · ") ||
    [...nodes.values()].map(node => node.lines.join(" ")).join(" · ");
  image.append(title);
  const markerId = `md-flow-arrow-${++markerSequence}`;
  const defs = svg("defs", {});
  const marker = svg("marker", { id: markerId, viewBox: "0 0 8 8", markerWidth: 7, markerHeight: 7, refX: 7, refY: 4, orient: "auto" });
  marker.append(svg("path", { d: "M0 0 L8 4 L0 8 Z", fill: "var(--muted)" }));
  defs.append(marker);
  image.append(defs);

  const origins = new Map([["root", { x: 0, y: 0 }]]);
  function drawBox(box: ElkNode, parent: SVGElement, originX = 0, originY = 0) {
    const { x = 0, y = 0, width = 0, height = 0 } = box;
    const id = box.id.slice("item:".length);
    const group = groups.get(id), node = nodes.get(id);
    const element = svg("g", { transform: `translate(${x} ${y})` });
    const shape = svg("rect", { width, height, rx: 8, stroke: "var(--card-line)", fill: group ? "var(--code)" : "var(--bubble)" });
    element.append(shape);
    if (group) {
      element.setAttribute("data-mermaid-group", id);
      element.append(label([group.label], width / 2, 24));
    } else if (node) {
      element.setAttribute("data-mermaid-node", id);
      element.append(label(node.lines, width / 2, 22));
    }
    origins.set(box.id, { x: originX + x, y: originY + y });
    for (const child of box.children ?? []) drawBox(child, element, originX + x, originY + y);
    parent.append(element);
  }
  for (const box of layout.children ?? []) drawBox(box, image);
  for (const edge of layout.edges ?? []) {
    const origin = origins.get(edge.container ?? "root");
    const sections = edge.sections;
    if (!origin || !sections?.length) return;
    const from = edge.sources[0]?.slice("item:".length), to = edge.targets[0]?.slice("item:".length);
    const group = svg("g", { "data-mermaid-edge": `${from} ${to}`, transform: `translate(${origin.x} ${origin.y})` });
    for (const section of sections) {
      const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
      const path = svg("polyline", { points: points.map(({ x, y }) => `${x},${y}`).join(" "), fill: "none", stroke: "var(--muted)" });
      if (!section.outgoingSections?.length) path.setAttribute("marker-end", `url(#${markerId})`);
      group.append(path);
    }
    image.append(group);
  }
  container.append(image);
}
