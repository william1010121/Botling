// Bot faces and chat text for the Remote v1 page (docs/remote-v1.md), built as DOM nodes (never innerHTML).
//
// A bot's `avatar` is a shape name (circle, square, diamond, …); the desktop app draws it as a coloured shape with eyes
// (desktop/src/renderer/avatars.ts, as the Swift app's Avatar.swift). The same shapes, colours and open eyes are drawn
// here with createElementNS, so the page bundles nothing of the desktop app. An unknown or empty shape is the main bot's
// circle. The colour is the one the desktop settled for the bot (its clash moves; the host sends it), else the shape's
// own. A bot at work has open eyes, an idle one closed eyes, as in the desktop's left column.

const NS = "http://www.w3.org/2000/svg";

const COLORS: Record<string, string> = {
  circle: "#FF4B42", star: "#FFC915", square: "#2F86F6", triangle: "#2E9E3A", diamond: "#9B5CF0",
  clover: "#FF7A0A", heart: "#FF7EA0", hexagon: "#10C2C2", drop: "#FFBE0B", pentagon: "#58B4FA",
  cloud: "#B5E43A", octagon: "#FF9A72", moon: "#1550CC", pill: "#FF72A0", ghost: "#9B4FEB", burst: "#FF5A45",
};

type Spec = [tag: string, attrs: Record<string, string | number>];

const f = (n: number) => Math.round(n * 1000) / 10; // 0..1 → 0..100 with one decimal
const polygon = (points: Array<[number, number]>): Spec[] => [["path", { d: `M${points.map(([x, y]) => `${f(x)} ${f(y)}`).join("L")}Z` }]];
const regular = (sides: number, rotation: number) => polygon(Array.from({ length: sides }, (_, i) => {
  const angle = rotation + (i * 2 * Math.PI) / sides;
  return [0.5 + 0.48 * Math.cos(angle), 0.5 + 0.48 * Math.sin(angle)] as [number, number];
}));
const circles = (list: Array<[number, number, number]>): Spec[] => list.map(([x, y, r]) => ["circle", { cx: f(x), cy: f(y), r: f(r) }]);
const star = (points: number, inner: number, cy: number, start: number) => polygon(Array.from({ length: points * 2 }, (_, i) => {
  const angle = start + (i * Math.PI) / points;
  const radius = i % 2 === 0 ? 0.5 : inner;
  return [0.5 + radius * Math.cos(angle), cy + radius * Math.sin(angle)] as [number, number];
}));

function body(shape: string): Spec[] {
  switch (shape) {
    case "square": return [["rect", { x: 6, y: 10, width: 88, height: 80, rx: 14 }]];
    case "pill": return [["rect", { x: 0, y: 20, width: 100, height: 60, rx: 30 }]];
    case "triangle": return polygon([[0.5, 0.06], [0.96, 0.9], [0.04, 0.9]]);
    case "diamond": return polygon([[0.5, 0.02], [0.98, 0.5], [0.5, 0.98], [0.02, 0.5]]);
    case "star": return star(5, 0.24, 0.54, -Math.PI / 2);
    case "hexagon": return regular(6, 0);
    case "pentagon": return regular(5, -Math.PI / 2);
    case "octagon": return regular(8, Math.PI / 8);
    case "burst": return star(12, 0.38, 0.5, 0);
    case "clover": return circles([[0.5, 0.27, 0.23], [0.5, 0.73, 0.23], [0.27, 0.5, 0.23], [0.73, 0.5, 0.23], [0.5, 0.5, 0.25]]);
    case "cloud": return circles([[0.3, 0.58, 0.22], [0.5, 0.42, 0.26], [0.72, 0.58, 0.22], [0.5, 0.66, 0.2]]);
    case "heart": return [["path", { d: "M50 92C22 72 4 58 4 36C4 8 40 4 50 22C60 4 96 8 96 36C96 58 78 72 50 92Z" }]];
    case "drop": return [["path", { d: "M50 4C64 22 90 40 90 62A40 40 0 0 1 10 62C10 40 36 22 50 4Z" }]];
    case "ghost": return [["path", { d: "M8 92V46A42 42 0 0 1 92 46V92Q78 98 64 86Q50 74 36 86Q22 98 8 92Z" }]];
    // The moon: a circle with a bite out of it (a mask, see face()).
    case "moon": return [["circle", { cx: 48, cy: 52, r: 44 }]];
    default: return [["circle", { cx: 50, cy: 50, r: 46 }]];
  }
}

function make(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  return el;
}

let moons = 0;

const HEX = /^#[0-9A-Fa-f]{6}$/;

/** A bot's face: its shape in its colour (`color` when it is a #RRGGBB), eyes open unless `asleep` (an SVG; unknown shapes are the circle). */
export function face(shape: string, look: { color?: string | null; asleep?: boolean } = {}): SVGSVGElement {
  const known = Object.hasOwn(COLORS, shape) ? shape : "circle";
  const fill = look.color && HEX.test(look.color) ? look.color : COLORS[known]!;
  const moon = known === "moon";
  const svg = make("svg", { viewBox: "-4 -4 108 108", "aria-hidden": "true", class: "face" }) as SVGSVGElement;
  svg.dataset.shape = known;
  // A same-coloured stroke rounds the polygons' corners, as in the desktop app.
  const group = make("g", { fill, stroke: fill, "stroke-width": moon ? 0 : 8, "stroke-linejoin": "round" });
  for (const [tag, attrs] of body(known)) group.append(make(tag, attrs));
  if (moon) {
    // Its own id: a shared one would resolve to the first moon's mask, which a hidden list (display: none) never draws.
    const id = `remote-moon-${++moons}`;
    const mask = make("mask", { id });
    mask.append(make("rect", { x: -4, y: -4, width: 108, height: 108, fill: "#fff" }), make("circle", { cx: 76, cy: 32, r: 30, fill: "#000" }));
    const defs = make("defs", {});
    defs.append(mask);
    svg.append(defs);
    group.setAttribute("mask", `url(#${id})`);
  }
  svg.append(group);
  const shift = moon ? -0.12 : 0;
  const eyeY = moon ? 0.6 : known === "triangle" ? 0.66 : known === "drop" ? 0.6 : known === "ghost" ? 0.45 : 0.48;
  const radius = moon ? 0.1 : 0.125;
  for (const x of [0.36 + shift, 0.64 + shift]) {
    if (look.asleep) {
      // Closed: a short dark arc, as the desktop draws a sleeping bot.
      const arc = f(radius * 0.8), cx = f(x), y = f(eyeY - radius * 0.3);
      svg.append(make("path", { d: `M${cx + arc * 0.94} ${y + arc * 0.34}A${arc} ${arc} 0 0 1 ${cx - arc * 0.94} ${y + arc * 0.34}`, fill: "none", stroke: "#000", "stroke-opacity": 0.75, "stroke-width": 4.5, "stroke-linecap": "round" }));
      continue;
    }
    svg.append(make("circle", { cx: f(x), cy: f(eyeY), r: f(radius), fill: "#fff" }));
    svg.append(make("circle", { cx: f(x + radius * 0.3), cy: f(eyeY + radius * 0.05), r: f(radius * 0.58), fill: "#000" }));
  }
  return svg;
}

/** A code span (`…`, on one line) or bold (**…**, starting and ending with a non-space, on one line). */
const INLINE = /`([^`\n]+)`|\*\*(\S|\S[^\n]*?\S)\*\*/g;

/**
 * Chat text with the inline Markdown a reply uses most: `code` and **bold** (code spans first: `**x**` inside backticks
 * stays literal). Built from text nodes and elements; the text is never parsed as HTML. Anything else stays as written
 * (lines keep their breaks through the CSS's pre-wrap).
 */
export function inline(text: string): Node[] {
  const out: Node[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > at) out.push(document.createTextNode(text.slice(at, index)));
    const el = document.createElement(match[1] !== undefined ? "code" : "strong");
    el.textContent = match[1] ?? match[2] ?? "";
    out.push(el);
    at = index + match[0].length;
  }
  if (at < text.length) out.push(document.createTextNode(text.slice(at)));
  return out;
}
