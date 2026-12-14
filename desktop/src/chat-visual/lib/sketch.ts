import { r1 } from "./text";

export type Point = [number, number];

/** Bow each stroke by less than a pixel. Endpoints stay fixed at ports and corners. */
export function sketchPath(points: Point[], seed: string): string {
  // A stable seed makes the same strokes in the browser and the chat diagram worker.
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.codePointAt(0)!, 16777619);
  const [x, y] = points[0];
  let path = `M${x} ${y}`;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i];
    const length = Math.hypot(bx - ax, by - ay);
    if (!length) continue;
    state = Math.imul(state, 1664525) + 1013904223 | 0;
    const bend = ((state >>> 24) / 255 - .5) * Math.min(2.5, length / 8);
    const mx = (ax + bx) / 2 - (by - ay) * bend / length;
    const my = (ay + by) / 2 + (bx - ax) * bend / length;
    path += `Q${r1(mx)} ${r1(my)} ${bx} ${by}`;
  }
  return path;
}

export function sketchBox(w: number, h: number, seed: string): string {
  const points: Point[] = [[9, 1], [w - 10, 1], [w - 2, 5], [w - 1, 11], [w - 1, h - 9],
    [w - 5, h - 2], [w - 10, h - 1], [10, h - 1], [3, h - 3], [1, h - 10], [1, 10], [4, 3], [9, 1]];
  return sketchPath(points, seed) + "Z";
}

export function sketchBorder(w: number, h: number, seed: string): string {
  return `<path class="sk-box" d="${sketchBox(w, h, seed)}"/><path class="sk-second" transform="translate(.6 -.5)" d="${sketchBox(w, h, seed + ":2")}"/>`;
}

export const SKETCH_ARROW = '<path d="M1 1Q4 2.7 9 5Q4.8 7 1 9.1" class="ah"/>';

export const SKETCH_CSS = `
.sketch {--sk-ink:var(--muted,#39363e);--sk-paper:var(--bubble,#fff);--sk-text:var(--text,#24222a)}
.sketch text,.sketch .sk-label{font-family:"Report Kalam","Report WenKai",var(--sys,system-ui);font-weight:400;color:var(--sk-text);fill:var(--sk-text)}
.sketch .nb,.sketch .sq-ab{fill:none;stroke:none}
.sketch .sk-box{fill:color-mix(in srgb,var(--sk-hue,var(--sk-paper)) 13%,var(--sk-paper));stroke:var(--sk-ink);stroke-width:1.3;stroke-linejoin:round}
.sketch .sk-second{fill:none;stroke:var(--sk-ink);stroke-opacity:.27;stroke-width:.75}
.sketch .sk-blue{--sk-hue:var(--blue,#5271b3)}.sketch .sk-purple{--sk-hue:var(--purple,#7656a6)}.sketch .sk-orange{--sk-hue:var(--orange,#b26927)}
.sketch .edge,.sketch .sq-arr{fill:none;stroke:var(--sk-ink);stroke-width:1.4;stroke-linejoin:round}
.sketch .dash{stroke-dasharray:5 4}
.sketch .ah,.sketch .sq-ah{fill:none;stroke:var(--sk-ink);stroke-width:1.45;stroke-linecap:round;stroke-linejoin:round}
.sketch .k-decision .sk-box{stroke-dasharray:4 3}
.sketch .nt{font-size:16px}.sketch .ns,.sketch .el text,.sketch .sk-key{font-size:13px}
.sketch .ns{fill:var(--sk-ink)}.sketch .nd.hot .sk-box{stroke:var(--error,#c33)}
.sketch .sk-label{width:100%;height:100%;text-align:center;line-height:1.05;white-space:nowrap}
.sketch .sk-label .katex{font-size:1em}
.sketch .el rect{fill:var(--sk-paper)}
.sketch .sk-region > path{fill:none;stroke:var(--faint,#777);stroke-opacity:.68;stroke-width:1;stroke-dasharray:5 4}
.sketch .sk-region-lane > path{fill:color-mix(in srgb,var(--sk-text) 3%,var(--sk-paper));stroke:var(--border,#ccc);stroke-opacity:1;stroke-dasharray:none}
.sketch .sk-region-label{font-size:15px;fill:var(--sk-text)}
.sketch .sk-region-lane .sk-region-label{font-size:17px;font-weight:600}
.sketch .sk-lane-fill{stroke-width:1;fill:color-mix(in srgb,var(--sk-hue) 6%,var(--sk-paper));stroke:color-mix(in srgb,var(--sk-hue) 40%,var(--border,#ccc))}
.sketch .sk-stage{font-size:17px;fill:var(--sk-text)}
.sketch :is(.sk-region-label,.sk-stage){stroke:var(--sk-paper);stroke-width:4px;paint-order:stroke}`;

/** The base diagram styles of the static chat image. */
export const DIAGRAM_CSS = `
.sketch .t-good{--tone:var(--green)}.sketch .t-warn{--tone:var(--orange)}
.sketch .t-bad{--tone:var(--error)}.sketch .t-info{--tone:var(--blue)}
.sketch .t-neutral{--tone:var(--unv)}.sketch .t-none{--tone:var(--border)}
.fl{display:block;width:100%;height:auto;font-family:var(--sys);overflow:visible}
.fl .nb{fill:var(--chip);stroke:var(--border);stroke-width:1}
.fl .k-start .nb,.fl .k-end .nb{fill:var(--hover)}
.fl .k-decision .nb{fill:var(--bubble);stroke:var(--muted);stroke-dasharray:4 3}
.fl .hot .nb{fill:color-mix(in srgb,var(--error) 16%,var(--bubble));stroke:var(--error);stroke-width:1.5}
.fl .nt{font-size:15px;font-weight:600;fill:var(--text)}
.fl .ns{font-size:12px;fill:var(--muted)}
.fl .ns.sc{fill:color-mix(in srgb,var(--tone) 65%,var(--text));font-weight:600}
.fl .edge{fill:none;stroke:var(--muted);stroke-width:1.5;stroke-linejoin:round}
.fl .edge.dash{stroke-dasharray:4 4}
.fl .ah{fill:none;stroke:var(--muted);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.fl .el rect{fill:var(--bubble)}
.fl .el text{font-size:13px;fill:var(--muted)}

/* native sequence diagram SVG (drawn by the chat diagram worker) */
.sq-svg{display:block;width:100%;height:auto;font-family:var(--sys);overflow:visible}
.sq-svg .sq-ab{fill:var(--chip);stroke:var(--border);stroke-width:1}
.sq-svg .sq-at{font-size:14px;font-weight:600;fill:var(--text)}
.sq-svg .sq-as{font-size:12px;fill:var(--muted)}
.sq-svg .sq-life{stroke:var(--line);stroke-width:1.4;stroke-dasharray:4 4}
.sq-svg .sq-lbg{fill:var(--bubble);fill-opacity:.92}
.sq-svg .sq-mt{font-size:13px;fill:var(--text)}
.sq-svg .sq-arr{fill:none;stroke:var(--faint);stroke-width:1.6;stroke-linejoin:round}
.sq-svg .sq-arr.dash{stroke-dasharray:4 4}
.sq-svg .sq-ah{fill:none;stroke:var(--faint);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.sq-svg .sq-nb{fill:var(--hover);stroke:var(--border);stroke-width:1}
.sq-svg .t-warn .sq-arr,.sq-svg .sq-arr.t-warn,.sq-svg .sq-ah.t-warn{stroke:var(--orange)}
.sq-svg .t-bad .sq-arr,.sq-svg .sq-arr.t-bad,.sq-svg .sq-ah.t-bad{stroke:var(--error)}
.sq-svg .t-bad .sq-mt{fill:var(--error);font-weight:600}
.sq-svg .t-info .sq-arr,.sq-svg .sq-arr.t-info,.sq-svg .sq-ah.t-info{stroke:var(--blue)}
.sq-svg .t-good .sq-arr,.sq-svg .sq-arr.t-good,.sq-svg .sq-ah.t-good{stroke:var(--green)}
.sq-svg .sq-note.t-warn .sq-nb{stroke:var(--orange);fill:color-mix(in srgb,var(--orange) 10%,var(--bubble))}
.sq-svg .sq-note.t-bad .sq-nb{stroke:var(--error);fill:color-mix(in srgb,var(--error) 10%,var(--bubble))}
` + SKETCH_CSS;
