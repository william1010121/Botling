import { createHash } from "node:crypto";
import { r1 } from "./text";

export type Point = [number, number];

/** Bow each stroke by less than a pixel. Endpoints stay fixed at ports and corners. */
export function sketchPath(points: Point[], seed: string): string {
  const offsets = createHash("sha256").update(seed).digest();
  const [x, y] = points[0];
  let path = `M${x} ${y}`;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i];
    const length = Math.hypot(bx - ax, by - ay);
    if (!length) continue;
    const bend = (offsets[i % offsets.length] / 255 - .5) * Math.min(2.5, length / 8);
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
.sketch .sk-region path{fill:none;stroke:var(--faint,#777);stroke-opacity:.68;stroke-width:1;stroke-dasharray:5 4}
.sketch .sk-region-lane path{fill:color-mix(in srgb,var(--sk-text) 3%,var(--sk-paper));stroke:var(--border,#ccc);stroke-opacity:1;stroke-dasharray:none}
.sketch .sk-region-label{font-size:15px;fill:var(--sk-text)}
.sketch .sk-region-lane .sk-region-label{font-size:17px;font-weight:600}`;
