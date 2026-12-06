import type { Rectangle } from "electron";
import { join } from "node:path";
import { z } from "zod";
import { stateFile } from "../../core/state-file";

const geometry = z.object({ x: z.int(), y: z.int(), width: z.int().positive(), height: z.int().positive() });
const defaults = { width: 980, height: 760, minWidth: 560, minHeight: 440 };

function overlap(a: Rectangle, b: Rectangle) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, width) * Math.max(0, height);
}

export function pilotWindowState(profile: string) {
  const file = stateFile<Rectangle | undefined>({
    path: join(profile, "window-state.json"), schema: geometry, fallback: () => undefined, onCorrupt: "fallback",
  });
  let saved = file.read();
  return {
    restore(primary: Rectangle, workAreas: readonly Rectangle[]) {
      let area = primary;
      let largest = saved ? overlap(saved, primary) : 0;
      if (saved) for (const workArea of workAreas) {
        const visible = overlap(saved, workArea);
        if (visible > largest) {
          area = workArea;
          largest = visible;
        }
      }
      const minWidth = Math.min(defaults.minWidth, area.width);
      const minHeight = Math.min(defaults.minHeight, area.height);
      const width = Math.min(area.width, Math.max(minWidth, saved?.width ?? defaults.width));
      const height = Math.min(area.height, Math.max(minHeight, saved?.height ?? defaults.height));
      const x = saved && largest > 0 ? saved.x : area.x + Math.floor((area.width - width) / 2);
      const y = saved && largest > 0 ? saved.y : area.y + Math.floor((area.height - height) / 2);
      return {
        x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
        y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
        width, height, minWidth, minHeight,
      };
    },
    save(bounds: Rectangle) {
      const next = geometry.safeParse(bounds);
      if (!next.success) return;
      const { x, y, width, height } = next.data;
      if (saved?.x === x && saved.y === y && saved.width === width && saved.height === height) return;
      try {
        file.write(next.data);
        saved = next.data;
      } catch {
        process.stderr.write("Pilot could not save its window bounds.\n");
      }
    },
  };
}
