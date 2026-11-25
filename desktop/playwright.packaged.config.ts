import { defineConfig } from "@playwright/test";

// The packaged build's smoke test (Phase 5b): `npm run test:packaged` after `npm run dist:mac`.
const profile = process.env.BOTLING_PACKAGED_PROFILE || "v2";
if (profile !== "v2" && profile !== "v4") throw new Error("Unknown packaged smoke profile.");

export default defineConfig({
  ...(profile === "v4" ? { testMatch: "**/v4-candidate.spec.ts" } : {}),
  // No packaged binary/relaunch may run during ordinary hidden validation.
  testIgnore: process.env.BOTLING_TEST_ALLOW_FOCUS !== "1" ? ["**/*"]
    : profile === "v2" ? ["**/v4-candidate.spec.ts"] : [],
  testDir: "test/packaged",
  timeout: 120_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: ".tmp/test-results-packaged",
});
