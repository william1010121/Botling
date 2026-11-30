/// <reference path="./elk-worker.d.ts" />
// Graph layout via elkjs (EPL-2.0 OR GPL-3.0, used unmodified; see NOTICE).
// Runs once at generation time in Node; the HTML only receives finished SVG coordinates.
// The layout engine is driven synchronously through elkjs's in-process worker dispatcher (the same
// code path ELK's own FakeWorker runs, minus its setTimeout), so a whole report renders in one
// synchronous call — the app can run it like its other one-shot commands (`--build-report`).
import { Worker as ElkWorker } from 'elkjs/lib/elk-worker.min.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { textWidth, wrapText, r1 } from './text';

export type GNode = { id: string; label: string; sub?: string; kind?: string; status?: string; statusLabel?: string };
export type GEdge = { from: string; to: string; label?: string; kind?: string };
export type PlacedNode = GNode & { x: number; y: number; w: number; h: number; lines: string[]; subLines: string[]; statusLines: string[] };
export type PlacedEdge = GEdge & { points: Array<[number, number]>; labelBox?: { x: number; y: number; w: number; h: number; lines: string[] } };
export type GraphLayout = { w: number; h: number; nodes: PlacedNode[]; edges: PlacedEdge[] };

const NODE_FONT = 15;
const SUB_FONT = 12;
const LABEL_FONT = 13;
export const LINE = 20;
export const SUB_LINE = 16;
export const LABEL_LINE = 17;
let worker: ElkWorker | null = null;
function elkLayout(graph: ElkNode): ElkNode {
  let reply: { error?: unknown; data?: ElkNode } | undefined;
  if (!worker) {
    worker = new ElkWorker();
    worker.onmessage = e => { reply = e.data; };
    worker.dispatcher.saveDispatch({ data: { cmd: 'register', algorithms: ['layered'], id: 0 } });
  }
  worker.onmessage = e => { reply = e.data; };
  worker.dispatcher.saveDispatch({ data: { cmd: 'layout', graph, id: 1 } });
  if (!reply || reply.error || !reply.data) throw new Error(`elk layout failed: ${String((reply?.error as Error)?.message ?? reply?.error ?? 'no reply')}`);
  return reply.data;
}

function nodeSize(node: GNode, maxWidth: number, minWidth: number) {
  const padding = node.kind === 'start' || node.kind === 'end' ? 44 : 32;
  const innerWidth = maxWidth - padding;
  const lines = wrapText(node.label, NODE_FONT, innerWidth);
  const subLines = wrapText(node.sub ?? '', SUB_FONT, innerWidth);
  const statusLines = wrapText(node.statusLabel ?? '', SUB_FONT, innerWidth);
  const textWidthPx = Math.max(
    ...lines.map(line => textWidth(line, NODE_FONT)),
    ...[...subLines, ...statusLines].map(line => textWidth(line, SUB_FONT)),
  );
  const w = Math.ceil(Math.max(minWidth, textWidthPx + padding));
  const h = 22 + lines.length * LINE + (subLines.length + statusLines.length) * SUB_LINE;
  return { w, h, lines, subLines, statusLines };
}

export function layoutGraph(nodes: GNode[], edges: GEdge[], dir: 'LR' | 'TB', minNodeWidth = 98): GraphLayout {
  const maxW = dir === 'LR' ? 190 : 236;
  // Wider nodes in a vertical diagram need compact placement to leave room for skip edges.
  const placement = dir === 'TB' && minNodeWidth > 98 ? 'LINEAR_SEGMENTS' : 'BRANDES_KOEPF';
  const sized = new Map(nodes.map(n => [n.id, nodeSize(n, maxW, minNodeWidth)]));
  const labelLines = edges.map(edge => wrapText(edge.label ?? '', LABEL_FONT, 136));
  const graph: ElkNode = elkLayout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': dir === 'LR' ? 'RIGHT' : 'DOWN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.spacing.nodeNode': '32',
      'elk.spacing.componentComponent': '30',
      'elk.layered.spacing.nodeNodeBetweenLayers': dir === 'LR' ? '58' : '42',
      'elk.layered.spacing.edgeNodeBetweenLayers': '18',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '12',
      'elk.spacing.edgeNode': '16',
      'elk.spacing.edgeEdge': '10',
      'elk.spacing.edgeLabel': '8',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.crossingMinimization.greedySwitch.type': 'TWO_SIDED',
      'elk.layered.nodePlacement.strategy': placement,
      'elk.layered.feedbackEdges': 'true',
      'elk.layered.thoroughness': '12',
      'elk.padding': '[top=8,left=8,bottom=8,right=8]',
      'elk.randomSeed': '1',
    },
    children: nodes.map(n => ({ id: `node:${n.id}`, width: sized.get(n.id)!.w, height: sized.get(n.id)!.h })),
    edges: edges.map((e, i) => ({
      id: `e${i}`, sources: [`node:${e.from}`], targets: [`node:${e.to}`],
      labels: e.label ? [{
        text: e.label,
        width: Math.ceil(Math.max(...labelLines[i].map(line => textWidth(line, LABEL_FONT)))) + 14,
        height: labelLines[i].length * LABEL_LINE + 6,
        layoutOptions: { 'elk.edgeLabels.placement': 'CENTER' },
      }] : [],
    })),
  });
  const placed: PlacedNode[] = nodes.map(n => {
    const c = graph.children!.find(k => k.id === `node:${n.id}`)!;
    return { ...n, ...sized.get(n.id)!, x: r1(c.x!), y: r1(c.y!) };
  });
  const placedEdges: PlacedEdge[] = edges.map((e, i) => {
    const ge = graph.edges!.find(k => k.id === `e${i}`)! as ElkExtendedEdge;
    const section = ge.sections?.[0];
    if (!section) throw new Error(`elk did not route edge ${i}`);
    const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]
      .map(({ x, y }): [number, number] => [r1(x), r1(y)]);
    const lab = ge.labels?.[0];
    const labelBox = lab && { x: r1(lab.x!), y: r1(lab.y!), w: lab.width!, h: lab.height!, lines: labelLines[i] };
    return { ...e, points, labelBox };
  });
  return { w: Math.ceil(graph.width!), h: Math.ceil(graph.height!), nodes: placed, edges: placedEdges };
}

/** Soften orthogonal bends while keeping the arrow tip on the destination boundary. */
export function roundedPath(points: Array<[number, number]>, radius = 4): string {
  if (points.length < 2) return '';
  let d = `M${points[0][0]} ${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1], [x, y] = points[i], [nx, ny] = points[i + 1];
    const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
    const ax = x - Math.sign(x - px) * r, ay = y - Math.sign(y - py) * r;
    const bx = x + Math.sign(nx - x) * r, by = y + Math.sign(ny - y) * r;
    d += `L${r1(ax)} ${r1(ay)}Q${x} ${y} ${r1(bx)} ${r1(by)}`;
  }
  const [x, y] = points[points.length - 1];
  return d + `L${x} ${y}`;
}
