#!/usr/bin/env node
// Convenience wrapper for rendering flowchart/sequence JSON into inline SVG via build-report.cjs.
// Bots should prefer `<report command> --diagram diagram.json [out.svg]` (works without system Node).
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bundle = join(here, "..", "..", "..", "build-report.cjs");
const cli = createRequire(import.meta.url)(bundle);
process.exitCode = await cli.runCli(["--diagram", ...process.argv.slice(2)]);
