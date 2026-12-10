// Playwright resolves browser metadata and injected scripts relative to its own package.
// Keep that package intact alongside the bundled Node entry points.
import { cpSync, realpathSync } from "node:fs";
import { join } from "node:path";

export function stageChartPreviewRuntime(desktop, out) {
  cpSync(realpathSync.native(join(desktop, "node_modules", "playwright-core")), join(out, "chart-preview-runtime"), { recursive: true });
}
