// Opt in via remote-test.sh --config. The regular desktop suite does not run mutations.
import { defineConfig, mergeConfig } from "vitest/config";
import desktop from "../../vitest.config.mts";

export default defineConfig(mergeConfig(desktop, {
  test: { globalSetup: ["./scripts/mutation/note-setup.mts"] },
}));
