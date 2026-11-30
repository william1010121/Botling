// Native flowchart & sequence diagram renderer for botling.report.
// Turns a small declarative JSON (nodes/edges or actors/messages) into a standalone,
// theme-aware inline SVG using the report plugin's ELK graph layout,
// so report writers never hand-compute coordinates or hand-write SVGs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { layoutGraph, layoutGrid, LINE, SUB_LINE, LABEL_LINE, type GEdge, type GNode, type PlacedNode } from "./lib/graph";
import { handwritingCss } from "./lib/handwriting";
import { mathCss, splitMath, typesetHtml } from "./lib/math";
import { sketchBox, sketchPath, DIAGRAM_CSS } from "./lib/sketch";
import { labels, statusEnum, statusTone, type Lang, type Status } from "./lib/i18n";
import { r1, textWidth, wrapText } from "./lib/text";

const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff]/;

function detectLang(sample: string, explicit?: Lang): Lang {
  if (explicit) return explicit;
  return CJK_RE.test(sample) ? "zh-Hant" : "en";
}

function escXml(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shortId(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 8);
}

function lettering(value: string, attributes: string): string {
  return `<text ${attributes} data-sk-label="${escXml(value)}">${escXml(value)}</text>`;
}

function flowLabel(value: string, x: number, y: number, width: number, size: number, cssClass: string): string {
  const segments = splitMath(value);
  if (!segments.some(segment => segment.kind === "math" && !segment.display)) {
    return lettering(value, `class="${cssClass}" x="${x}" y="${y}" text-anchor="middle"`);
  }
  const literal = segments.filter(segment => segment.kind !== "math").map(segment => segment.kind === "dollar" ? "$" : segment.raw).join("");
  const math = typesetHtml(escXml(value)).replace(/<svg\b/g, '<svg data-botling-math=""');
  return `<foreignObject x="${x - width / 2}" y="${y - size + 1}" width="${width}" height="${size + 5}"><div xmlns="http://www.w3.org/1999/xhtml" class="sk-label ${cssClass}" style="font-size:${size}px" data-sk-label="${escXml(literal)}">${math}</div></foreignObject>`;
}

function sketchBorder(w: number, h: number, seed: string): string {
  return `<path class="sk-box" d="${sketchBox(w, h, seed)}"/><path class="sk-second" transform="translate(.6 -.5)" d="${sketchBox(w, h, seed + ":2")}"/>`;
}

const FlowNodeSchema = z.object({
  id: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9_.:-]+$/),
  label: z.string().trim().min(1).max(60).optional(),
  text: z.string().trim().min(1).max(120).optional(),
  sub: z.string().trim().min(1).max(60).optional(),
  shape: z.string().trim().min(1).max(100).optional(),
  group: z.string().trim().min(1).max(32).optional(),
  at: z.tuple([z.number().int().min(0).max(24), z.number().int().min(0).max(24)]).optional(),
  status: statusEnum.optional(),
  kind: z.enum(["step", "decision", "start", "end"]).optional(),
}).refine((n) => Boolean(n.label || n.text), { message: "node requires label" });

const GridPointSchema = z.tuple([z.number().min(-1).max(25), z.number().min(-1).max(25)]);

const FlowEdgeSchema = z.object({
  from: z.string().trim().min(1),
  to: z.string().trim().min(1),
  label: z.string().trim().min(1).max(32).optional(),
  kind: z.enum(["solid", "dashed"]).optional(),
  dashed: z.boolean().optional(),
  route: z.enum(["hv", "vh", "hvh", "vhv"]).optional(),
  via: z.array(GridPointSchema).min(1).max(12).optional(),
  labelAt: GridPointSchema.optional(),
});

const FlowchartSchema = z.object({
  type: z.enum(["flowchart", "flow"]).optional(),
  kind: z.enum(["flowchart", "flow"]).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  dir: z.enum(["LR", "TB"]).optional(),
  direction: z.enum(["LR", "TB"]).optional(),
  lang: z.enum(["zh-Hant", "en"]).optional(),
  layout: z.enum(["auto", "grid"]).optional(),
  gridGap: z.tuple([z.number().int().min(44).max(140), z.number().int().min(44).max(140)]).optional(),
  regions: z.array(z.object({
    label: z.string().trim().min(1).max(48),
    nodes: z.array(z.string()).min(1).max(40),
    kind: z.enum(["lane", "group"]).optional(),
  })).max(8).optional(),
  legend: z.array(z.object({
    id: z.string().trim().min(1).max(32),
    label: z.string().trim().min(1).max(32),
    tone: z.enum(["blue", "purple", "orange"]),
  })).max(6).optional(),
  minNodeWidth: z.number().int().min(98).max(190).optional(),
  nodes: z.array(FlowNodeSchema).min(2).max(40),
  edges: z.array(FlowEdgeSchema).max(80).default([]),
});

const SeqActorSchema = z.union([
  z.string().trim().min(1).max(40),
  z.object({
    id: z.string().trim().min(1).max(40).optional(),
    name: z.string().trim().min(1).max(40).optional(),
    label: z.string().trim().min(1).max(40).optional(),
    sub: z.string().trim().min(1).max(40).optional(),
  }).refine((a) => Boolean(a.label || a.name || a.id), { message: "actor requires label or name" }),
]);

const SeqMessageSchema = z.object({
  from: z.union([z.string().trim().min(1), z.number().int().nonnegative()]),
  to: z.union([z.string().trim().min(1), z.number().int().nonnegative()]).optional(),
  label: z.string().trim().min(1).max(80),
  kind: z.enum(["call", "reply", "note"]).optional(),
  reply: z.boolean().optional(),
  status: statusEnum.optional(),
  tone: z.enum(["good", "warn", "bad", "info", "neutral"]).optional(),
});

const SequenceSchema = z.object({
  type: z.literal("sequence").optional(),
  kind: z.literal("sequence").optional(),
  title: z.string().trim().min(1).max(120).optional(),
  lang: z.enum(["zh-Hant", "en"]).optional(),
  actors: z.array(SeqActorSchema).min(2).max(8),
  messages: z.array(SeqMessageSchema).min(1).max(30).optional(),
  steps: z.array(SeqMessageSchema).min(1).max(30).optional(),
}).refine((s) => Boolean((s.messages && s.messages.length) || (s.steps && s.steps.length)), {
  message: "sequence diagram requires messages (or steps)",
});

export interface DiagramResult {
  kind: "flowchart" | "sequence";
  svg: string;
  ariaLabel: string;
}

function renderFlowNodeShape(n: PlacedNode): string {
  const { w, h } = n;
  const rx = n.kind === "start" || n.kind === "end" ? 16 : 9;
  return `<rect class="nb" width="${r1(w)}" height="${r1(h)}" rx="${rx}"/>`;
}

function renderFlowchart(parsed: z.infer<typeof FlowchartSchema>): DiagramResult {
  const dir = parsed.dir ?? parsed.direction ?? "LR";
  const idMap = new Map<string, number>();
  const gNodes: GNode[] = parsed.nodes.map((n, idx) => {
    if (idMap.has(n.id)) throw new Error(`duplicate node id "${n.id}"`);
    idMap.set(n.id, idx);
    let mainLabel = n.label ?? "";
    let subLabel = n.sub;
    if (!mainLabel && n.text) {
      const parts = n.text.split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
      mainLabel = parts[0] ?? n.id;
      if (!subLabel && parts.length > 1) subLabel = parts.slice(1).join(" · ");
    }
    return {
      id: n.id,
      label: mainLabel,
      shape: n.shape,
      at: n.at,
      group: n.group,
      ...(subLabel ? { sub: subLabel } : {}),
      ...(n.kind ? { kind: n.kind } : {}),
      ...(n.status ? { status: n.status } : {}),
    };
  });

  const gEdges: GEdge[] = parsed.edges.map((e, idx) => {
    if (!idMap.has(e.from)) throw new Error(`edges[${idx}].from references unknown node id "${e.from}"`);
    if (!idMap.has(e.to)) throw new Error(`edges[${idx}].to references unknown node id "${e.to}"`);
    const edgeKind = e.kind ?? (e.dashed ? "dashed" : "solid");
    return {
      from: e.from,
      to: e.to,
      route: e.route,
      via: e.via,
      labelAt: e.labelAt,
      ...(e.label ? { label: e.label } : {}),
      ...(edgeKind === "dashed" ? { kind: "dashed" } : {}),
    };
  });

  const sample = [parsed.title ?? "", ...gNodes.map((n) => `${n.label} ${n.sub ?? ""}`)].join(" ");
  const lang = detectLang(sample, parsed.lang);
  const dict = labels[lang];
  const legend = parsed.legend ?? [];
  const tones = new Map(legend.map(entry => [entry.id, entry.tone]));
  if (tones.size !== legend.length) throw new Error("diagram legend ids must be unique");
  for (const node of gNodes) {
    if (node.group && !tones.has(node.group)) throw new Error(`node "${node.id}" uses an unknown legend group`);
  }
  if (parsed.layout !== "grid" && (parsed.gridGap || parsed.regions || gNodes.some(node => node.at)
    || gEdges.some(edge => edge.route || edge.via || edge.labelAt))) {
    throw new Error('at, route, via, labelAt, gridGap and regions require layout: "grid"');
  }
  const nodes = gNodes.map(n => ({
    ...n,
    statusLabel: n.status && Object.hasOwn(dict.status, n.status) ? dict.status[n.status as Status] : undefined,
  }));
  const graph = parsed.layout === "grid"
    ? layoutGrid(nodes, gEdges, dir, parsed.minNodeWidth, { gap: parsed.gridGap, regions: parsed.regions })
    : layoutGraph(nodes, gEdges, dir, parsed.minNodeWidth);
  const width = Math.max(graph.w, ...legend.map(entry => Math.ceil(textWidth(entry.label, 13)) + 32));
  let legendX = 9, legendY = graph.h + 13;
  const keys: string[] = [];
  for (const entry of legend) {
    const entryWidth = Math.ceil(textWidth(entry.label, 13)) + 34;
    if (legendX > 9 && legendX + entryWidth > width) { legendX = 9; legendY += 21; }
    keys.push(`<rect class="sk-box sk-${entry.tone}" x="${legendX}" y="${legendY - 10}" width="12" height="12" rx="3"/>`);
    keys.push(lettering(entry.label, `class="sk-key" x="${legendX + 18}" y="${legendY + 1}"`));
    legendX += entryWidth;
  }
  const height = legend.length ? legendY + 11 : graph.h;
  const markerId = `fl-${shortId(JSON.stringify({ dir, gNodes, gEdges }))}-a`;
  const ariaLabel = parsed.title ?? gNodes.map((n) => n.label).join(" → ");

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="fl wide sketch" data-botling-diagram="flowchart" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="max-width:${width}px" role="img" aria-label="${escXml(ariaLabel)}" data-zoom="" tabindex="0">`,
  );
  parts.push(
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1Q4 2.7 9 5Q4.8 7 1 9.1" class="ah"/></marker></defs>`,
  );

  const regions = (graph.regions ?? []).sort((a, b) => Number(b.kind === "lane") - Number(a.kind === "lane"));
  for (const { x, y, w, h, label, kind } of regions) {
    parts.push(`<g class="sk-region sk-region-${kind ?? "group"}" transform="translate(${x} ${y})">`);
    parts.push(`<path d="${sketchBox(w, h, label)}"/>`);
    parts.push(lettering(label, 'class="sk-region-label" x="14" y="22"'), "</g>");
  }

  for (const e of graph.edges) {
    const cls = e.kind === "dashed" ? "edge dash" : "edge";
    parts.push(`<path class="${cls}" d="${sketchPath(e.points, `${e.from}:${e.to}`)}" marker-end="url(#${markerId})"/>`);
  }

  for (const { labelBox } of graph.edges) {
    if (!labelBox) continue;
    const { x, y, w, h, lines } = labelBox;
    parts.push(`<g class="el" transform="translate(${x} ${y})"><rect width="${w}" height="${h}" rx="5"/>`);
    lines.forEach((line, i) => {
      parts.push(flowLabel(line, r1(w / 2), 16 + i * LABEL_LINE, w, 13, "sk-key"));
    });
    parts.push("</g>");
  }

  for (const n of graph.nodes) {
    const status = n.status as Status | undefined;
    const tone = status && Object.hasOwn(statusTone, status) ? statusTone[status] : "none";
    const hot = status === "blocked" || status === "risk" ? " hot" : "";
    const x = r1(n.w / 2);
    const swatch = n.group ? ` sk-${tones.get(n.group)}` : "";
    parts.push(`<g class="nd k-${n.kind ?? "step"} t-${tone}${hot}${swatch}" transform="translate(${n.x} ${n.y})">`);
    parts.push(renderFlowNodeShape(n));
    parts.push(sketchBorder(n.w, n.h, n.id));
    n.lines.forEach((line, i) => {
      parts.push(flowLabel(line, x, 26 + i * LINE, n.w, 16, "nt"));
    });
    let y = 24 + n.lines.length * LINE;
    for (const line of n.subLines) {
      parts.push(flowLabel(line, x, y, n.w, 13, "ns"));
      y += SUB_LINE;
    }
    for (const line of n.statusLines) {
      parts.push(flowLabel(line, x, y, n.w, 13, "ns sc"));
      y += SUB_LINE;
    }
    parts.push("</g>");
  }

  parts.push(...keys, "</svg>");
  return { kind: "flowchart", svg: parts.join(""), ariaLabel };
}

interface NormalizedActor {
  id: string;
  label: string;
  subLines: string[];
  lines: string[];
  boxW: number;
  boxH: number;
}

function renderSequence(parsed: z.infer<typeof SequenceSchema>): DiagramResult {
  const rawMsgs = parsed.messages ?? parsed.steps ?? [];
  const actorIndex = new Map<string, number>();
  const actors: NormalizedActor[] = parsed.actors.map((raw, idx) => {
    const label = typeof raw === "string" ? raw : (raw.label ?? raw.name ?? raw.id ?? `Actor ${idx + 1}`);
    const id = typeof raw === "string" ? raw : (raw.id ?? raw.name ?? label);
    const sub = typeof raw === "string" ? undefined : raw.sub;
    const lines = wrapText(label, 14, 146);
    const subLines = wrapText(sub ?? "", 12, 146);
    const maxLineW = Math.max(...lines.map(l => textWidth(l, 14)), ...subLines.map(l => textWidth(l, 12)));
    const boxW = Math.max(112, Math.ceil(maxLineW + 26));
    const boxH = 20 + lines.length * 18 + subLines.length * 16;
    if (!actorIndex.has(id)) actorIndex.set(id, idx);
    if (!actorIndex.has(label)) actorIndex.set(label, idx);
    return { id, label, subLines, lines, boxW, boxH };
  });

  const resolveActor = (ref: string | number, field: string, stepIdx: number): number => {
    if (typeof ref === "number") {
      if (ref < 0 || ref >= actors.length) throw new Error(`messages[${stepIdx}].${field} index ${ref} out of range (0..${actors.length - 1})`);
      return ref;
    }
    const found = actorIndex.get(ref);
    if (found === undefined) throw new Error(`messages[${stepIdx}].${field} references unknown actor "${ref}"`);
    return found;
  };

  const resolved = rawMsgs.map((m, idx) => {
    const kind: "call" | "reply" | "note" = m.kind ?? (m.reply ? "reply" : "call");
    const from = resolveActor(m.from, "from", idx);
    const to = m.to === undefined ? from : resolveActor(m.to, "to", idx);
    const status = m.status as Status | undefined;
    const tone = m.tone ?? (status && Object.hasOwn(statusTone, status) ? statusTone[status] : "none");
    return { from, to, label: m.label, kind, tone, status };
  });

  const sample = [parsed.title ?? "", ...actors.map((a) => a.label), ...resolved.map((m) => m.label)].join(" ");
  const lang = detectLang(sample, parsed.lang);
  const dict = labels[lang];
  const headerH = Math.max(...actors.map((a) => a.boxH));

  // Column spacing: ensure actor boxes never collide and adjacent labels fit cleanly.
  const padX = 24;
  const n = actors.length;
  const gaps = new Array<number>(Math.max(0, n - 1)).fill(0);
  for (let i = 0; i < n - 1; i++) {
    gaps[i] = Math.max(160, (actors[i]!.boxW + actors[i + 1]!.boxW) / 2 + 28);
  }
  for (const m of resolved) {
    if (m.kind !== "note" && Math.abs(m.to - m.from) === 1) {
      const lo = Math.min(m.from, m.to);
      const needed = Math.min(240, Math.ceil(textWidth(m.label, 13) + 40));
      if (needed > gaps[lo]!) gaps[lo] = needed;
    }
  }
  const cx: number[] = [];
  let curX = padX + actors[0]!.boxW / 2;
  cx.push(curX);
  for (let i = 0; i < n - 1; i++) {
    curX += gaps[i]!;
    cx.push(curX);
  }
  const totalW = Math.ceil(cx[n - 1]! + actors[n - 1]!.boxW / 2 + padX);
  const topY = 16;
  const lifeTop = topY + headerH;

  // Layout each step vertically.
  interface PlacedStep {
    y: number;
    h: number;
    from: number;
    to: number;
    kind: "call" | "reply" | "note";
    tone: string;
    lines: string[];
  }
  const placed: PlacedStep[] = [];
  let curY = lifeTop + 26;
  for (let i = 0; i < resolved.length; i++) {
    const m = resolved[i]!;
    const statusText = m.status && Object.hasOwn(dict.status, m.status) ? dict.status[m.status] : undefined;
    const spanPx = m.kind === "note"
      ? Math.min(260, Math.max(160, totalW - padX * 2))
      : m.from === m.to
        ? 150
        : Math.max(120, Math.abs(cx[m.to]! - cx[m.from]!) - 30);
    const fullLabel = statusText ? `${m.label}（${statusText}）` : m.label;
    const lines = wrapText(fullLabel, 13, Math.min(260, spanPx));
    const h = m.kind === "note"
      ? 22 + lines.length * 16 + 14
      : m.from === m.to
        ? 26 + lines.length * 16 + 18
        : 18 + lines.length * 16 + 14;
    placed.push({ y: curY, h, from: m.from, to: m.to, kind: m.kind, tone: m.tone, lines });
    curY += h;
  }

  const showBottomActors = resolved.length >= 7;
  const lifeBottom = curY + 10;
  const totalH = showBottomActors ? lifeBottom + headerH + 16 : lifeBottom + 14;
  const uid = `sq-${shortId(JSON.stringify({ actors: actors.map((a) => a.label), resolved }))}`;
  const ariaLabel = parsed.title ?? `${actors.map((a) => a.label).join(" · ")}（${resolved.length} steps）`;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="sq-svg sketch" data-botling-diagram="sequence" viewBox="0 0 ${r1(totalW)} ${r1(totalH)}" width="${r1(totalW)}" height="${r1(totalH)}" style="max-width:${r1(totalW)}px" role="img" aria-label="${escXml(ariaLabel)}" data-zoom="" tabindex="0">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="${uid}-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5Q5 3 9 5Q5.2 7 1 8.5" class="sq-ah"/></marker>` +
      `<marker id="${uid}-a-warn" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5Q5 3 9 5Q5.2 7 1 8.5" class="sq-ah t-warn"/></marker>` +
      `<marker id="${uid}-a-bad" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5Q5 3 9 5Q5.2 7 1 8.5" class="sq-ah t-bad"/></marker>` +
      `<marker id="${uid}-a-info" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5Q5 3 9 5Q5.2 7 1 8.5" class="sq-ah t-info"/></marker>` +
      `<marker id="${uid}-a-good" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5Q5 3 9 5Q5.2 7 1 8.5" class="sq-ah t-good"/></marker>` +
    `</defs>`,
  );

  // Lifelines first (behind arrows and notes).
  for (let i = 0; i < n; i++) {
    parts.push(`<line class="sq-life" x1="${r1(cx[i]!)}" y1="${r1(lifeTop)}" x2="${r1(cx[i]!)}" y2="${r1(lifeBottom)}"/>`);
  }

  const drawActorBoxes = (y: number) => {
    for (let i = 0; i < n; i++) {
      const a = actors[i]!;
      const bx = r1(cx[i]! - a.boxW / 2);
      parts.push(`<g class="sq-actor" transform="translate(${bx} ${r1(y)})">`);
      parts.push(sketchBorder(a.boxW, headerH, a.id));
      const textBlockH = a.lines.length * 18 + a.subLines.length * 16;
      const startY = (headerH - textBlockH) / 2 + 13;
      a.lines.forEach((line, li) => {
        parts.push(lettering(line, `class="sq-at" x="${r1(a.boxW / 2)}" y="${r1(startY + li * 18)}" text-anchor="middle"`));
      });
      a.subLines.forEach((line, li) => {
        parts.push(lettering(line, `class="sq-as" x="${r1(a.boxW / 2)}" y="${r1(startY + a.lines.length * 18 + li * 16)}" text-anchor="middle"`));
      });
      parts.push("</g>");
    }
  };
  drawActorBoxes(topY);
  if (showBottomActors) drawActorBoxes(lifeBottom);

  // Steps.
  const markerFor = (tone: string) => {
    if (tone === "warn" || tone === "bad" || tone === "info" || tone === "good") return `${uid}-a-${tone}`;
    return `${uid}-a`;
  };

  for (const s of placed) {
    const toneCls = s.tone !== "none" ? ` t-${s.tone}` : "";
    if (s.kind === "note") {
      const noteW = Math.max(130, Math.min(280, Math.ceil(Math.max(...s.lines.map((l) => textWidth(l, 13))) + 38)));
      const noteH = 12 + s.lines.length * 16;
      const center = (cx[s.from]! + cx[s.to]!) / 2;
      const nx = Math.max(12, Math.min(totalW - noteW - 12, center - noteW / 2));
      const ny = s.y;
      parts.push(`<g class="sq-step sq-note${toneCls}">`);
      parts.push(`<rect class="sq-nb" x="${r1(nx)}" y="${r1(ny)}" width="${r1(noteW)}" height="${r1(noteH)}" rx="8"/>`);
      s.lines.forEach((line, li) => {
        parts.push(lettering(line, `class="sq-mt" x="${r1(nx + noteW / 2)}" y="${r1(ny + 17 + li * 16)}" text-anchor="middle"`));
      });
      parts.push("</g>");
      continue;
    }

    const x1 = cx[s.from]!;
    const x2 = cx[s.to]!;
    const isReply = s.kind === "reply";
    const lineCls = `sq-arr${isReply ? " dash" : ""}${toneCls}`;
    const mk = markerFor(s.tone);

    if (s.from === s.to) {
      // Put the loop on the side with room and keep the label inside the SVG.
      const side = x1 < totalW / 2 ? 1 : -1;
      const loopW = side * 36;
      const labelX = x1 + side * 10;
      const anchor = side === 1 ? "start" : "end";
      const lyTop = s.y + s.lines.length * 16 + 4;
      const lyBot = lyTop + 20;
      parts.push(`<g class="sq-step${toneCls}">`);
      s.lines.forEach((line, li) => {
        parts.push(lettering(line, `class="sq-mt" x="${r1(labelX)}" y="${r1(s.y + 13 + li * 16)}" text-anchor="${anchor}"`));
      });
      parts.push(`<path class="${lineCls}" d="${sketchPath([[x1, lyTop], [x1 + loopW, lyTop], [x1 + loopW, lyBot], [x1 + side * 3, lyBot]], s.lines.join(""))}" marker-end="url(#${mk})"/>`);
      parts.push("</g>");
      continue;
    }

    const midX = (x1 + x2) / 2;
    const arrowY = s.y + s.lines.length * 16 + 6;
    const dirSign = x2 > x1 ? 1 : -1;
    const startX = x1 + dirSign * 4;
    const endX = x2 - dirSign * 6;
    parts.push(`<g class="sq-step${toneCls}">`);
    // Subtle pill behind label so vertical lifelines crossed by multi-hop messages stay clean.
    const labelW = Math.ceil(Math.max(...s.lines.map((l) => textWidth(l, 13))) + 24);
    const labelH = s.lines.length * 16 + 4;
    parts.push(`<rect class="sq-lbg" x="${r1(midX - labelW / 2)}" y="${r1(s.y - 1)}" width="${r1(labelW)}" height="${r1(labelH)}" rx="4"/>`);
    s.lines.forEach((line, li) => {
      parts.push(lettering(line, `class="sq-mt" x="${r1(midX)}" y="${r1(s.y + 12 + li * 16)}" text-anchor="middle"`));
    });
    parts.push(`<path class="${lineCls}" d="${sketchPath([[startX, arrowY], [endX, arrowY]], s.lines.join(""))}" marker-end="url(#${mk})"/>`);
    parts.push("</g>");
  }

  parts.push("</svg>");
  return { kind: "sequence", svg: parts.join(""), ariaLabel };
}

/** Render a flowchart or sequence JSON object into a standalone inline SVG. */
export function renderDiagram(raw: unknown): DiagramResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("diagram JSON must be an object with nodes/edges (flowchart) or actors/messages (sequence)");
  }
  const obj = raw as Record<string, unknown>;
  const declared = obj.type ?? obj.kind;
  const isSeq = declared === "sequence" || (declared === undefined && Array.isArray(obj.actors));
  const isFlow = declared === "flowchart" || declared === "flow" || (declared === undefined && Array.isArray(obj.nodes));
  if (isSeq) {
    const parsed = SequenceSchema.safeParse(obj);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`invalid sequence diagram: ${msg}`);
    }
    return renderSequence(parsed.data);
  }
  if (isFlow) {
    const parsed = FlowchartSchema.safeParse(obj);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`invalid flowchart diagram: ${msg}`);
    }
    return renderFlowchart(parsed.data);
  }
  throw new Error("cannot determine diagram kind: provide nodes/edges (flowchart) or actors/messages (sequence)");
}

/** Read and render a diagram JSON file on disk. */
export function renderDiagramFile(filePath: string): DiagramResult {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  const result = renderDiagram(raw);
  const css = DIAGRAM_CSS + handwritingCss(result.svg) + mathCss(result.svg);
  return { ...result, svg: result.svg.replace(/^(<svg[^>]*>)/, (_tag, open) => `${open}<style>${css}</style>`) };
}
