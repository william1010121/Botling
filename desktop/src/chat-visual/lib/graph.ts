/// <reference path="./elk-worker.d.ts" />
// Graph layout via elkjs (EPL-2.0 OR GPL-3.0, used unmodified; see desktop/assets/chat-visual/NOTICE).
// Runs once at generation time in Node; the HTML only receives finished SVG coordinates.
// The layout engine is driven synchronously through elkjs's in-process worker dispatcher (the same
// code path ELK's own FakeWorker runs, minus its setTimeout), so a whole diagram renders in one
// synchronous call inside the short-lived chat diagram worker (worker.ts).
import { Worker as ElkWorker } from 'elkjs/lib/elk-worker.min.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { textWidth, wrapText, r1 } from './text';
import type { Point } from './sketch';

export type GNode = { id: string; label: string; sub?: string; kind?: string; status?: string; statusLabel?: string; shape?: string; at?: Point; group?: string };
export type GEdge = { from: string; to: string; label?: string; kind?: string; route?: 'hv' | 'vh' | 'hvh' | 'vhv'; via?: Point[]; labelAt?: Point };
export type PlacedNode = GNode & { x: number; y: number; w: number; h: number; lines: string[]; subLines: string[]; statusLines: string[] };
export type PlacedEdge = GEdge & { points: Array<[number, number]>; labelBox?: { x: number; y: number; w: number; h: number; lines: string[] } };
export type GraphLayout = { w: number; h: number; nodes: PlacedNode[]; edges: PlacedEdge[]; regions?: PlacedRegion[] };
type GridRegion = { label: string; nodes: string[]; kind?: 'lane' | 'group' };
type PlacedRegion = GridRegion & { x: number; y: number; w: number; h: number };
type GridOptions = { gap?: Point; regions?: GridRegion[]; chatGrid?: boolean };

const NODE_FONT = 15;
const SUB_FONT = 13;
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
  const subLines = wrapText([node.sub, node.shape].filter(Boolean).join('\n'), SUB_FONT, innerWidth);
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

/** Fixed grid for diagrams whose branches and stage alignment are known by the author. */
export function layoutGrid(nodes: GNode[], edges: GEdge[], dir: 'LR' | 'TB', minWidth = 98, options: GridOptions = {}): GraphLayout {
  const sizes = nodes.map(node => ({ ...node, ...nodeSize(node, 202, minWidth) }));
  const [colGap, rowGap] = options.gap ?? [44, 44];
  const colWidth = Math.max(...sizes.map(node => node.w)) + colGap;
  const rowHeight = Math.max(...sizes.map(node => node.h)) + rowGap;
  const center = ([column, row]: Point): Point => [r1(column * colWidth), r1(row * rowHeight)];
  const cells = new Set<string>();
  const placed = sizes.map(node => {
    if (!node.at) throw new Error(`grid node "${node.id}" needs at: [column, row]`);
    const key = node.at.join(',');
    if (cells.has(key)) throw new Error(`multiple nodes at grid cell ${key}`);
    cells.add(key);
    const [cx, cy] = center(node.at);
    return { ...node, x: cx - node.w / 2, y: cy - node.h / 2 };
  });
  const byId = new Map(placed.map(node => [node.id, node]));
  const placedEdges = edges.map((edge): PlacedEdge => {
    const source = byId.get(edge.from)!;
    const target = byId.get(edge.to)!;
    const a = center(source.at!);
    const b = center(target.at!);
    const preferred = edge.route ?? (dir === 'LR' ? 'hvh' : 'vhv');
    const routes: NonNullable<GEdge['route']>[] = [preferred];
    if (options.chatGrid && !edge.route && !edge.via) {
      routes.push(dir === 'LR' ? 'vhv' : 'hvh', 'hv', 'vh');
    }
    let points: Point[] | undefined;
    for (const route of routes) {
      const path = [a, ...(edge.via ? edge.via.map(center) : bends(a, b, route)), b]
        .filter(([x, y], i, arr) => i === 0 || x !== arr[i - 1][0] || y !== arr[i - 1][1]);
      if (path.length < 2 || path.some(([x, y], i) => i && x !== path[i - 1][0] && y !== path[i - 1][1])) {
        throw new Error(`grid edge "${edge.from}" → "${edge.to}" needs orthogonal waypoints`);
      }
      path[0] = port(source, a, path[1]);
      path[path.length - 1] = port(target, b, path[path.length - 2]);
      if (!path.some((p, i) => i && placed.some(node => cutsNode(path[i - 1], p, node)))) {
        points = path;
        break;
      }
    }
    if (!points) throw new Error(`grid edge "${edge.from}" → "${edge.to}" crosses a node; set route or via`);
    const labelBox = edge.label ? labelBeside(points, edge.label) : undefined;
    if (edge.labelAt && labelBox) {
      const [x, y] = center(edge.labelAt);
      labelBox.x = x - labelBox.w / 2;
      labelBox.y = y - labelBox.h / 2;
      if (placed.some(node => overlaps(labelBox, node))) {
        throw new Error(`grid edge "${edge.from}" → "${edge.to}" label overlaps a node; move labelAt`);
      }
    }
    return { ...edge, points, labelBox };
  });

  const memberships = (options.regions ?? []).map(region => {
    const members = region.nodes.map(id => {
      const node = byId.get(id);
      if (!node) throw new Error(`region "${region.label}" references unknown node "${id}"`);
      return node;
    });
    return { region, members };
  });
  // Saved chat diagrams can describe stages by columns. Only turn the bands when
  // their column spans form a partition and their row spans actually overlap.
  const lanes = memberships.filter(({ region }) => region.kind === 'lane');
  function separated(axis: 0 | 1): boolean {
    const spans = lanes.map(({ members }) => {
      const cells = members.map(node => node.at![axis]);
      return { start: Math.min(...cells), end: Math.max(...cells) };
    }).sort((a, b) => a.start - b.start);
    return spans.every((span, i) => !i || span.start > spans[i - 1].end);
  }
  const columns = options.chatGrid && lanes.length > 1 && separated(0) && !separated(1);
  const regions = memberships.map(({ region, members }): PlacedRegion => {
    const lane = region.kind === 'lane';
    const horizontal = lane && !columns ? placed : members;
    const vertical = lane && columns ? placed : members;
    const side = lane && !columns ? 29 : 14;
    const x = Math.min(...horizontal.map(node => node.x)) - side;
    const y = Math.min(...vertical.map(node => node.y)) - (lane ? 45 : 32);
    const right = Math.max(...horizontal.map(node => node.x + node.w)) + side;
    const bottom = Math.max(...vertical.map(node => node.y + node.h)) + (lane ? 26 : 14);
    return { ...region, x, y, w: right - x, h: bottom - y };
  });
  const bounds = [
    ...regions,
    ...placed.map(({ x, y, w, h }) => ({ x, y, w, h })),
    ...placedEdges.flatMap(edge => edge.points.map(([x, y]) => ({ x, y, w: 0, h: 0 }))),
    ...placedEdges.flatMap(edge => edge.labelBox ? [edge.labelBox] : []),
  ];
  const left = Math.min(...bounds.map(box => box.x)) - 9;
  const top = Math.min(...bounds.map(box => box.y)) - 9;
  const width = Math.ceil(Math.max(...bounds.map(box => box.x + box.w)) - left + 9);
  const height = Math.ceil(Math.max(...bounds.map(box => box.y + box.h)) - top + 9);
  for (const node of placed) { node.x = r1(node.x - left); node.y = r1(node.y - top); }
  for (const edge of placedEdges) {
    edge.points = edge.points.map(([x, y]) => [r1(x - left), r1(y - top)]);
    if (edge.labelBox) { edge.labelBox.x -= left; edge.labelBox.y -= top; }
  }
  for (const region of regions) {
    region.x = r1(region.x - left);
    region.y = r1(region.y - top);
  }
  return { w: width, h: height, nodes: placed, edges: placedEdges, regions };
}

function bends([ax, ay]: Point, [bx, by]: Point, route: NonNullable<GEdge['route']>): Point[] {
  if (ax === bx || ay === by) return [];
  const mx = (ax + bx) / 2, my = (ay + by) / 2;
  switch (route) {
    case 'hv': return [[bx, ay]];
    case 'vh': return [[ax, by]];
    case 'hvh': return [[mx, ay], [mx, by]];
    case 'vhv': return [[ax, my], [bx, my]];
  }
}

function port(node: PlacedNode, [x, y]: Point, [tx, ty]: Point): Point {
  return x === tx ? [x, y + Math.sign(ty - y) * node.h / 2] : [x + Math.sign(tx - x) * node.w / 2, y];
}

function cutsNode([ax, ay]: Point, [bx, by]: Point, { x, y, w, h }: PlacedNode): boolean {
  return ax === bx
    ? x < ax && ax < x + w && Math.min(ay, by) < y + h && Math.max(ay, by) > y
    : y < ay && ay < y + h && Math.min(ax, bx) < x + w && Math.max(ax, bx) > x;
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: typeof a): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function labelBeside(points: Point[], text: string): NonNullable<PlacedEdge['labelBox']> {
  let a = points[0], b = points[1], longest = -1;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i];
    const length = Math.abs(ax - bx) + Math.abs(ay - by);
    if (length > longest) { a = points[i - 1]; b = points[i]; longest = length; }
  }
  const lines = wrapText(text, LABEL_FONT, 136);
  const w = Math.ceil(Math.max(...lines.map(line => textWidth(line, LABEL_FONT)))) + 14;
  const h = lines.length * LABEL_LINE + 6;
  const x = (a[0] + b[0]) / 2;
  const y = (a[1] + b[1]) / 2;
  return { x: a[0] === b[0] ? x + 5 : x - w / 2, y: a[0] === b[0] ? y - h / 2 : y - h - 5, w, h, lines };
}
