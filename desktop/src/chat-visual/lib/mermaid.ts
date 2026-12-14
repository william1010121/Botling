import type { ELK, ElkExtendedEdge, ElkNode } from "elkjs/lib/elk.bundled.js";
import { sketchBorder, sketchBox, sketchPath, SKETCH_ARROW } from "./sketch";
import { escXml, r1, textWidth, wrapText } from "./text";

const directions = new Map([
  ["TD", "DOWN"], ["TB", "DOWN"], ["BT", "UP"], ["LR", "RIGHT"], ["RL", "LEFT"],
]);
const nodeToken = /^([A-Za-z_][\w-]{0,63}?)(?:\["([^"]+)"\])?(?=\s*(?:-->|$))/;
const groupLine = /^subgraph\s+([A-Za-z_][\w-]{0,63})\s*\["([^"]+)"\]$/;
const lineHeight = 20;
const groupFont = 17;
const nodeFont = 16;
const detailFont = 13;
const regionLabelX = 43;
const regionLabelY = 28;
const laneTones = ["blue", "purple", "orange"] as const;
const circledNumbers = [..."①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"];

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

function stageLabel(number: string | undefined, x: number, y: number, title: string) {
  if (!number || circledNumbers.some(mark => title.startsWith(mark))) return "";
  return `<text class="sk-stage" x="${x}" y="${y}" data-sk-label="${number}" aria-hidden="true">${number}</text>`;
}

function nodeLabel(lines: string[], x: number, y: number): string {
  const spans = lines.map((line, index) =>
    `<tspan class="${index ? "ns" : "nt"}" x="${x}" y="${y + index * lineHeight}">${escXml(line)}</tspan>`);
  return `<text text-anchor="middle" data-sk-label="${escXml(lines.join(" "))}">${spans.join("")}</text>`;
}

function regionLabel(title: string, lines: string[]): string {
  let start = 0;
  const spans = lines.map((line, index) => {
    // Keep the original spaces in textContent and copied source even when the heading wraps.
    const end = index === lines.length - 1 ? title.length : title.indexOf(line, start) + line.length;
    const text = title.slice(start, end);
    start = end;
    return `<tspan x="${regionLabelX}" y="${regionLabelY + index * lineHeight}">${escXml(text)}</tspan>`;
  });
  return `<text class="sk-region-label" data-sk-label="${escXml(title)}">${spans.join("")}</text>`;
}

function numberStages(boxes: ElkNode[]): Map<string, string> {
  const top = (box: ElkNode) => box.y ?? 0;
  const left = (box: ElkNode) => box.x ?? 0;
  const rows: ElkNode[][] = [];
  for (const box of [...boxes].sort((a, b) => top(a) - top(b))) {
    const row = rows.at(-1);
    // Titles within one line of each other belong to the same visual row.
    if (row && top(box) - top(row[0]!) < lineHeight) row.push(box);
    else rows.push([box]);
  }
  const readingOrder = rows.flatMap(row => row.sort((a, b) => left(a) - left(b)));
  return new Map(readingOrder.map((box, index) => [box.id, circledNumbers[index] ?? `${index + 1}.`]));
}

let layoutEngine: Promise<ELK> | undefined;

/** Preserve saved Mermaid compounds and orthogonal routes using the report sketch strokes and lettering. */
export async function renderMermaidDiagram(source: string, markerId = "md-flow-arrow") {
  const parsed = parseFlowchart(source);
  if (!parsed) return;
  const { direction, nodes, groups, links } = parsed;
  const layoutId = (id: string) => `item:${id}`;
  const children: ElkNode[] = [];
  const groupBoxes = new Map<string, ElkNode>();
  const tones = new Map<string, string>();
  const groupLabels = new Map<string, string[]>();
  for (const [id, group] of groups) {
    tones.set(id, laneTones[groupBoxes.size % laneTones.length]);
    const box: ElkNode = { id: layoutId(id), children: [], layoutOptions: {
      "elk.direction": group.direction ?? direction,
    } };
    groupBoxes.set(id, box);
    children.push(box);
  }
  for (const [id, { lines, group }] of nodes) {
    const width = Math.ceil(Math.max(...lines.map((line, index) => textWidth(line, index ? detailFont : nodeFont))) + 36);
    const box = { id: layoutId(id), width: Math.max(98, width), height: lines.length * lineHeight + (group ? 18 : 37) };
    const siblings = group ? groupBoxes.get(group)?.children : children;
    siblings?.push(box);
  }
  for (const [id, box] of groupBoxes) {
    if (!box.children?.length) return;
    // This width fits even when ELK puts all the children in a single column.
    const innerWidth = Math.max(...box.children.map(child => child.width ?? 0));
    const lines = wrapText(groups.get(id)!.label, groupFont, innerWidth + 32 - regionLabelX - 16);
    groupLabels.set(id, lines);
    const top = 44 + Math.max(0, lines.length - 1) * lineHeight;
    box.layoutOptions!["elk.padding"] = `[top=${top},left=16,bottom=16,right=16]`;
  }

  const edges: ElkExtendedEdge[] = links.map(({ from, to }, index) => ({
    id: `edge:${index}`, sources: [layoutId(from)], targets: [layoutId(to)],
  }));
  layoutEngine ??= import("elkjs/lib/elk.bundled.js").then(({ default: Elk }) => new Elk({ algorithms: ["layered"] }));
  const engine = await layoutEngine;
  const layout = await engine.layout<ElkNode>({ id: "root", children, edges, layoutOptions: {
    "elk.algorithm": "layered", "elk.direction": direction, "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.edgeRouting": "ORTHOGONAL", "elk.layered.spacing.nodeNodeBetweenLayers": "40",
  } });
  const width = Math.ceil(layout.width ?? 0), height = Math.ceil(layout.height ?? 0);
  if (!width || !height) return;
  const ariaLabel = ([...groups.values()].map(group => group.label).join(" · ") ||
    [...nodes.values()].map(node => node.lines.join(" ")).join(" · ")).slice(0, 5_000);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" class="sketch" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" data-mermaid-flowchart="">`,
    `<title>${escXml(ariaLabel)}</title>`,
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">${SKETCH_ARROW}</marker></defs>`,
  ];

  const stageNumbers = numberStages(layout.children ?? []);
  const laneBackdrops: string[] = [];
  const layerStart = parts.length;
  const origins = new Map([["root", { x: 0, y: 0 }]]);
  function drawBox(box: ElkNode, originX = 0, originY = 0) {
    const { x = 0, y = 0, width = 0, height = 0 } = box;
    const id = box.id.slice("item:".length);
    const group = groups.get(id), node = nodes.get(id);
    const stage = stageNumbers.get(box.id);
    const transform = `transform="translate(${x} ${y})"`;
    if (group) {
      laneBackdrops.push(`<path class="sk-lane-fill sk-${tones.get(id)}" ${transform} d="${sketchBox(width, height, id)}"/>`);
      parts.push(`<g class="sk-region sk-region-lane" data-mermaid-group="${id}" ${transform}>`);
      parts.push(stageLabel(stage, 14, regionLabelY, group.label));
      parts.push(regionLabel(group.label, groupLabels.get(id)!));
    } else if (node) {
      const tone = node.group ? tones.get(node.group) : "blue";
      parts.push(`<g class="nd sk-${tone}" data-mermaid-node="${id}" ${transform}>`);
      parts.push(sketchBorder(width, height, id));
      parts.push(stageLabel(stage, 12, 20, node.lines[0] ?? ""));
      parts.push(nodeLabel(node.lines, r1(width / 2), node.group ? 24 : 42));
    }
    origins.set(box.id, { x: originX + x, y: originY + y });
    for (const child of box.children ?? []) drawBox(child, originX + x, originY + y);
    parts.push("</g>");
  }
  for (const box of layout.children ?? []) drawBox(box);
  const edgeLayer = ["<g>"];
  for (const edge of layout.edges ?? []) {
    const origin = origins.get(edge.container ?? "root");
    const sections = edge.sections;
    if (!origin || !sections?.length) return;
    const from = edge.sources[0]?.slice("item:".length), to = edge.targets[0]?.slice("item:".length);
    edgeLayer.push(`<g data-mermaid-edge="${from} ${to}" transform="translate(${origin.x} ${origin.y})">`);
    for (const section of sections) {
      const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
      const path = sketchPath(points.map(({ x, y }) => [r1(x), r1(y)]), edge.id);
      const marker = section.outgoingSections?.length ? "" : ` marker-end="url(#${markerId})"`;
      edgeLayer.push(`<path class="edge" d="${path}"${marker}/>`);
    }
    edgeLayer.push("</g>");
  }
  // Keep arrows above lane fills and below titles and nodes.
  parts.splice(layerStart, 0, ...laneBackdrops, ...edgeLayer, "</g>");
  parts.push("</svg>");
  return { svg: parts.join(""), ariaLabel };
}
