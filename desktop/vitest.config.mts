import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Tests that exercise macOS-only machinery. They are not run elsewhere because the code under test
// cannot run there (ditto, codesign, the Antigravity helper, a .app bundle's install script), not because they fail.
const macOnly = [
  "agy-mcp", "agy-acp", "agy-full-permission", "agy-runtime-settings", "agy-runtime-settings-core", "agy-workers",
].map((name) => `test/unit/${name}.test.ts`);

// Reads the packaged helper, which only a macOS arm64 build produces.
const needsHelper = existsSync("out/core/agy-file-helper.base64") ? [] : ["test/unit/agy-runtime-install.test.ts"];

export default defineConfig({
  cacheDir: ".cache/vite",
  // Tests that drive Web/src (the chat page's composer) import CodeMirror themselves. CI installs Web's packages on their own
  // (npm ci --prefix ../Web), so Web/src would get Web/node_modules' copy and the test desktop's: two @codemirror/state
  // instances, and an extension from one is "unrecognized" by the other. One copy, desktop's, for both (locally Web/node_modules
  // is a link to desktop's, so nothing changes there).
  resolve: { dedupe: ["@codemirror/state", "@codemirror/view", "@codemirror/commands"] },
  test: {
    include: ["test/unit/**/*.test.ts", "test/live/**/*.test.ts", "builtin-plugins/*/test/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      ...(process.platform === "darwin" ? [] : macOnly),
      ...needsHelper,
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: "forks",
    setupFiles: ["./test/setup-env.ts"],
    // Each file may launch several core/CLI children. Bound aggregate CPU/process pressure by default.
    maxWorkers: 2,
    reporters: ["default", "./test/failure-reporter.ts"],
  },
});
