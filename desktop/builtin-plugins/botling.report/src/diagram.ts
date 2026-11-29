// Native flowchart & sequence diagram renderer for botling.report.
// Turns a small declarative JSON (nodes/edges or actors/messages) into a standalone,
// theme-aware inline SVG using Botling's existing ELK graph layout (core/graph.ts),
// so report writers never hand-compute coordinates or hand-write SVGs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { layoutGraph, LINE, roundedPath, type GEdge, type GNode, type PlacedNode } from "../../../reports/v2/core/graph";
import { labels, statusEnum, statusTone, type Lang, type Status } from "../../../reports/v2/core/i18n";
import { r1, textWidth, wrapText } from "../../../reports/v2/core/text";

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

const FlowNodeSchema = z.object({
  id: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9_.:-]+$/),
  label: z.string().trim().min(1).max(60).optional(),
  text: z.string().trim().min(1).max(120).optional(),
  sub: z.string().trim().min(1).max(60).optional(),
  status: statusEnum.optional(),
  kind: z.enum(["step", "decision", "start", "end"]).optional(),
}).refine((n) => Boolean(n.label || n.text), { message: "node requires label" });

const FlowEdgeSchema = z.object({
  from: z.string().trim().min(1),
  to: z.string().trim().min(1),
  label: z.string().trim().min(1).max(32).optional(),
  kind: z.enum(["solid", "dashed"]).optional(),
  dashed: z.boolean().optional(),
});

const FlowchartSchema = z.object({
  type: z.enum(["flowchart", "flow"]).optional(),
  kind: z.enum(["flowchart", "flow"]).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  dir: z.enum(["LR", "TB"]).optional(),
  direction: z.enum(["LR", "TB"]).optional(),
  lang: z.enum(["zh-Hant", "en"]).optional(),
  nodes: z.array(FlowNodeSchema).min(2).max(25),
  edges: z.array(FlowEdgeSchema).max(50).default([]),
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
  if (n.kind === "decision") {
    return `<polygon class="nb" points="10,0 ${r1(w - 10)},0 ${r1(w)},${r1(h / 2)} ${r1(w - 10)},${r1(h)} 10,${r1(h)} 0,${r1(h / 2)}"/>`;
  }
  const rx = n.kind === "start" || n.kind === "end" ? r1(h / 2) : 12;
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
      ...(e.label ? { label: e.label } : {}),
      ...(edgeKind === "dashed" ? { kind: "dashed" } : {}),
    };
  });

  const sample = [parsed.title ?? "", ...gNodes.map((n) => `${n.label} ${n.sub ?? ""}`)].join(" ");
  const lang = detectLang(sample, parsed.lang);
  const dict = labels[lang];
  const graph = layoutGraph(gNodes, gEdges, dir);
  const markerId = `fl-${shortId(JSON.stringify({ dir, gNodes, gEdges }))}-a`;
  const ariaLabel = parsed.title ?? gNodes.map((n) => n.label).join(" → ");

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="fl wide" data-botling-diagram="flowchart" viewBox="0 0 ${r1(graph.w)} ${r1(graph.h)}" width="${r1(graph.w)}" height="${r1(graph.h)}" style="max-width:${r1(graph.w)}px" role="img" aria-label="${escXml(ariaLabel)}" data-zoom="" tabindex="0">`,
  );
  parts.push(
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1L9 5L1 9" class="ah"/></marker></defs>`,
  );

  for (const e of graph.edges) {
    const cls = e.kind === "dashed" ? "edge dash" : "edge";
    parts.push(`<path class="${cls}" d="${roundedPath(e.points)}" marker-end="url(#${markerId})"/>`);
  }

  for (const e of graph.edges) {
    if (e.label && e.lx !== undefined && e.ly !== undefined && e.lw !== undefined) {
      parts.push(
        `<g class="el" transform="translate(${r1(e.lx)} ${r1(e.ly)})"><rect width="${r1(e.lw)}" height="18" rx="6"/><text x="${r1(e.lw / 2)}" y="13" text-anchor="middle">${escXml(e.label)}</text></g>`,
      );
    }
  }

  for (const n of graph.nodes) {
    const status = n.status as Status | undefined;
    const tone = status && Object.hasOwn(statusTone, status) ? statusTone[status] : "none";
    const centered = n.kind === "decision" || n.kind === "start" || n.kind === "end";
    const tx = centered ? r1(n.w / 2) : 16;
    const anchor = centered ? "middle" : "start";
    const top = 25;
    const hot = status === "blocked" || status === "risk" ? " hot" : "";
    parts.push(`<g class="nd k-${n.kind ?? "step"} t-${tone}${hot}" transform="translate(${r1(n.x)} ${r1(n.y)})">`);
    parts.push(renderFlowNodeShape(n));
    if (status && !centered) {
      parts.push(`<rect class="sb" x="0" y="10" width="3" height="${r1(n.h - 20)}" rx="1.5"/>`);
    }
    n.lines.forEach((line, i) => {
      parts.push(`<text class="nt" x="${tx}" y="${r1(top + i * LINE)}" text-anchor="${anchor}">${escXml(line)}</text>`);
    });
    if (n.sub || status) {
      const subY = r1(top + n.lines.length * LINE + 1);
      const statusSpan = status && Object.hasOwn(dict.status, status)
        ? `<tspan class="sc">${escXml(dict.status[status])}</tspan>`
        : "";
      const sep = statusSpan && n.sub ? " · " : "";
      const subEsc = n.sub ? escXml(n.sub) : "";
      parts.push(`<text class="ns" x="${tx}" y="${subY}" text-anchor="${anchor}">${statusSpan}${sep}${subEsc}</text>`);
    }
    parts.push("</g>");
  }

  parts.push("</svg>");
  return { kind: "flowchart", svg: parts.join(""), ariaLabel };
}

interface NormalizedActor {
  id: string;
  label: string;
  sub?: string;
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
    const lines = wrapText(label, 13.5, 148, 2);
    const maxLineW = Math.max(...lines.map((l) => textWidth(l, 13.5)), sub ? textWidth(sub, 11.5) : 0);
    const boxW = Math.max(108, Math.min(184, Math.ceil(maxLineW + 26)));
    const boxH = 16 + lines.length * 17 + (sub ? 15 : 0);
    if (!actorIndex.has(id)) actorIndex.set(id, idx);
    if (!actorIndex.has(label)) actorIndex.set(label, idx);
    return { id, label, ...(sub ? { sub } : {}), lines, boxW, boxH };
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
    gaps[i] = Math.max(152, (actors[i]!.boxW + actors[i + 1]!.boxW) / 2 + 28);
  }
  for (const m of resolved) {
    if (m.kind !== "note" && Math.abs(m.to - m.from) === 1) {
      const lo = Math.min(m.from, m.to);
      const needed = Math.min(240, Math.ceil(textWidth(m.label, 12.5) + 46));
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
    idx: number;
    y: number;
    h: number;
    from: number;
    to: number;
    kind: "call" | "reply" | "note";
    tone: string;
    lines: string[];
    statusText?: string;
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
    const lines = wrapText(fullLabel, 12.5, spanPx, 2);
    const h = m.kind === "note"
      ? 22 + lines.length * 16 + 14
      : m.from === m.to
        ? 26 + lines.length * 16 + 18
        : 18 + lines.length * 16 + 14;
    placed.push({ idx: i + 1, y: curY, h, from: m.from, to: m.to, kind: m.kind, tone: m.tone, lines, statusText });
    curY += h;
  }

  const showBottomActors = resolved.length >= 7;
  const lifeBottom = curY + 10;
  const totalH = showBottomActors ? lifeBottom + headerH + 16 : lifeBottom + 14;
  const uid = `sq-${shortId(JSON.stringify({ actors: actors.map((a) => a.label), resolved }))}`;
  const ariaLabel = parsed.title ?? `${actors.map((a) => a.label).join(" · ")}（${resolved.length} steps）`;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="sq-svg" data-botling-diagram="sequence" viewBox="0 0 ${r1(totalW)} ${r1(totalH)}" width="${r1(totalW)}" height="${r1(totalH)}" style="max-width:${r1(totalW)}px" role="img" aria-label="${escXml(ariaLabel)}" data-zoom="" tabindex="0">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="${uid}-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L9 5L1 8.5" class="sq-ah"/></marker>` +
      `<marker id="${uid}-a-warn" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L9 5L1 8.5" class="sq-ah t-warn"/></marker>` +
      `<marker id="${uid}-a-bad" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L9 5L1 8.5" class="sq-ah t-bad"/></marker>` +
      `<marker id="${uid}-a-info" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L9 5L1 8.5" class="sq-ah t-info"/></marker>` +
      `<marker id="${uid}-a-good" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L9 5L1 8.5" class="sq-ah t-good"/></marker>` +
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
      parts.push(`<rect class="sq-ab" width="${r1(a.boxW)}" height="${r1(headerH)}" rx="10"/>`);
      const textBlockH = a.lines.length * 17 + (a.sub ? 14 : 0);
      const startY = (headerH - textBlockH) / 2 + 13;
      a.lines.forEach((line, li) => {
        parts.push(`<text class="sq-at" x="${r1(a.boxW / 2)}" y="${r1(startY + li * 17)}" text-anchor="middle">${escXml(line)}</text>`);
      });
      if (a.sub) {
        parts.push(`<text class="sq-as" x="${r1(a.boxW / 2)}" y="${r1(startY + a.lines.length * 17)}" text-anchor="middle">${escXml(a.sub)}</text>`);
      }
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
      const noteW = Math.max(130, Math.min(280, Math.ceil(Math.max(...s.lines.map((l) => textWidth(l, 12.5))) + 38)));
      const noteH = 12 + s.lines.length * 16;
      const nx = Math.max(12, Math.min(totalW - noteW - 12, cx[s.from]! - noteW / 2));
      const ny = s.y;
      parts.push(`<g class="sq-step sq-note${toneCls}">`);
      parts.push(`<rect class="sq-nb" x="${r1(nx)}" y="${r1(ny)}" width="${r1(noteW)}" height="${r1(noteH)}" rx="8"/>`);
      s.lines.forEach((line, li) => {
        const prefix = li === 0 ? `<tspan class="sq-num">${s.idx} </tspan>` : "";
        parts.push(`<text class="sq-mt" x="${r1(nx + noteW / 2)}" y="${r1(ny + 17 + li * 16)}" text-anchor="middle">${prefix}${escXml(line)}</text>`);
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
      // Self-call loop to the right.
      const loopW = 34;
      const lyTop = s.y + s.lines.length * 16 + 4;
      const lyBot = lyTop + 20;
      parts.push(`<g class="sq-step${toneCls}">`);
      s.lines.forEach((line, li) => {
        const prefix = li === 0 ? `<tspan class="sq-num">${s.idx} </tspan>` : "";
        parts.push(`<text class="sq-mt" x="${r1(x1 + 8)}" y="${r1(s.y + 13 + li * 16)}" text-anchor="start">${prefix}${escXml(line)}</text>`);
      });
      parts.push(`<path class="${lineCls}" d="M ${r1(x1)} ${r1(lyTop)} H ${r1(x1 + loopW)} V ${r1(lyBot)} H ${r1(x1 + 3)}" marker-end="url(#${mk})"/>`);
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
    const labelW = Math.ceil(Math.max(...s.lines.map((l) => textWidth(l, 12.5))) + 24);
    const labelH = s.lines.length * 16 + 4;
    parts.push(`<rect class="sq-lbg" x="${r1(midX - labelW / 2)}" y="${r1(s.y - 1)}" width="${r1(labelW)}" height="${r1(labelH)}" rx="4"/>`);
    s.lines.forEach((line, li) => {
      const prefix = li === 0 ? `<tspan class="sq-num">${s.idx} </tspan>` : "";
      parts.push(`<text class="sq-mt" x="${r1(midX)}" y="${r1(s.y + 12 + li * 16)}" text-anchor="middle">${prefix}${escXml(line)}</text>`);
    });
    parts.push(`<line class="${lineCls}" x1="${r1(startX)}" y1="${r1(arrowY)}" x2="${r1(endX)}" y2="${r1(arrowY)}" marker-end="url(#${mk})"/>`);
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
  return renderDiagram(raw);
}
