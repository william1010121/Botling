// CLI entry for botling.report's `--build-report` app command (bundled as build-report.cjs).
// Works both via `Botling 3 --build-report ...` (required and invoked by report-cli.ts)
// and directly via `node build-report.cjs ...`.
//
// Usage:
//   <report command> body.html /abs/path/artifacts/report.html [--shell shell.html] [--strict] [--json]
//   <report command> --check body.html [--shell shell.html] [--strict] [--json]
//   <report command> --diagram diagram.json [out.svg] [--json]
import { parentPort, workerData } from "node:worker_threads";
import { renderChatDiagramRequest } from "./chat-diagram";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildReport, type BuildReportOptions } from "./build-report";
import { renderDiagramFile } from "./diagram";

export const USAGE =
  "Usage: <report command> body.html /abs/path/artifacts/report.html [--shell shell.html] [--strict] [--json]" +
  " | --check body.html [--strict] [--json]" +
  " | --diagram diagram.json [out.svg] [--json]";

export interface CliIO {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
}

const defaultIO: CliIO = {
  stdout: (s) => writeSync(1, s),
  stderr: (s) => writeSync(2, s),
};

/**
 * Symlink-safe atomic file write (L-002): O_CREAT|O_EXCL|O_NOFOLLOW temp beside target + dev:ino check + rename.
 * `tempName` names the temp file (a test seam, so a test can plant a link at that name); the default is unguessable.
 */
export function writeFileAtomicSafe(
  destPath: string,
  content: string,
  allowedExts: readonly string[],
  tempName: () => string = () => `.botling-report.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
): string {
  const destination = resolve(destPath);
  const ext = extname(destination).toLowerCase();
  if (!allowedExts.includes(ext)) {
    throw new Error(`output must end with ${allowedExts.join(" or ")}: "${destPath}"`);
  }
  const parent = dirname(destination);
  if (!existsSync(parent)) {
    // Allow creating a single missing `artifacts` leaf directory when its parent exists as a directory.
    const grand = dirname(parent);
    if (basename(parent) === "artifacts" && existsSync(grand) && statSync(grand).isDirectory()) {
      mkdirSync(parent);
    } else {
      throw new Error(`output directory does not exist: "${parent}"`);
    }
  }
  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() && !parentStat.isSymbolicLink()) {
    throw new Error(`output parent is not a directory: "${parent}"`);
  }
  const realParent = realpathSync.native(parent);
  const finalDest = join(realParent, basename(destination));

  if (existsSync(finalDest)) {
    const existing = lstatSync(finalDest);
    if (existing.isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink: "${destination}"`);
    }
    if (!existing.isFile()) {
      throw new Error(`refusing to overwrite non-file: "${destination}"`);
    }
  }

  const tmpPath = join(realParent, basename(tempName()));
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeSync(fd, content, 0, "utf8");
    const fdStat = fstatSync(fd);
    const pathStat = lstatSync(tmpPath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink() || fdStat.dev !== pathStat.dev || fdStat.ino !== pathStat.ino) {
      throw new Error("atomic write verification failed (dev:ino mismatch)");
    }
    closeSync(fd);
    fd = null;
    if (existsSync(finalDest) && lstatSync(finalDest).isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink: "${destination}"`);
    }
    renameSync(tmpPath, finalDest);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  return realParent === parent ? destination : finalDest;
}

function defaultShellPath(): string {
  const beside = join(__dirname, "skills", "report", "shell.html");
  if (existsSync(beside)) return beside;
  const fromSrc = join(__dirname, "..", "skills", "report", "shell.html");
  if (existsSync(fromSrc)) return fromSrc;
  return beside;
}

interface ParsedArgs {
  mode: "build" | "check" | "diagram";
  positional: string[];
  shellPath?: string;
  strict: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  let mode: "build" | "check" | "diagram" = "build";
  let shellPath: string | undefined;
  let strict = false;
  let json = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--check") {
      if (mode === "diagram") throw new Error(USAGE);
      mode = "check";
    } else if (arg === "--diagram") {
      if (mode === "check") throw new Error(USAGE);
      mode = "diagram";
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--shell") {
      const next = argv[++i];
      if (!next) throw new Error("--shell requires a file path");
      shellPath = next;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option "${arg}". ${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  return { mode, positional, shellPath, strict, json };
}

/** Run the `--build-report` CLI; returns exit code (0 ok, 1 error). Never throws. */
export async function runCli(
  argv: string[],
  io: CliIO = defaultIO,
  renderPlotly?: BuildReportOptions["renderPlotly"],
): Promise<number> {
  let wantsJson = argv.includes("--json");
  const emitJson = (payload: unknown) => io.stdout(JSON.stringify(payload) + "\n");

  try {
    const parsed = parseArgs(argv);
    wantsJson = parsed.json;

    if (parsed.mode === "diagram") {
      const [input, output, ...extra] = parsed.positional;
      if (!input || extra.length > 0) throw new Error(USAGE);
      const rendered = renderDiagramFile(resolve(input));
      if (output) {
        const written = writeFileAtomicSafe(output, rendered.svg, [".svg", ".html"]);
        if (parsed.json) {
          emitJson({ ok: true, kind: rendered.kind, outPath: written, ariaLabel: rendered.ariaLabel });
        } else {
          io.stdout(`wrote ${rendered.kind} SVG: ${written}\n`);
        }
      } else if (parsed.json) {
        emitJson({ ok: true, kind: rendered.kind, svg: rendered.svg, ariaLabel: rendered.ariaLabel });
      } else {
        io.stdout(rendered.svg + "\n");
      }
      return 0;
    }

    if (parsed.mode === "check") {
      const [bodyPath, ...extra] = parsed.positional;
      if (!bodyPath || extra.length > 0) throw new Error(USAGE);
      const result = await buildReport({
        bodyPath,
        shellPath: parsed.shellPath ?? defaultShellPath(),
        strict: parsed.strict,
        renderPlotly,
      });
      if (parsed.json) {
        emitJson({ ok: result.ok, errors: result.errors, warnings: result.warnings, stats: result.stats });
      } else {
        for (const e of result.errors) io.stderr(`error: ${e}\n`);
        io.stdout(`checked ${resolve(bodyPath)}: ${result.warnings.length} warning(s)\n`);
        for (const w of result.warnings) io.stdout(`warn: ${w}\n`);
      }
      return result.ok ? 0 : 1;
    }

    const [bodyPath, outPath, ...extra] = parsed.positional;
    if (!bodyPath || !outPath || extra.length > 0) throw new Error(USAGE);
    const result = await buildReport({
      bodyPath,
      shellPath: parsed.shellPath ?? defaultShellPath(),
      strict: parsed.strict,
      renderPlotly,
    });
    if (!result.ok || !result.html) {
      if (parsed.json) {
        emitJson({ ok: false, errors: result.errors, warnings: result.warnings, stats: result.stats });
      } else {
        for (const e of result.errors) io.stderr(`error: ${e}\n`);
        for (const w of result.warnings) io.stdout(`warn: ${w}\n`);
      }
      return 1;
    }

    const written = writeFileAtomicSafe(outPath, result.html, [".html"]);
    const safeTitle = (result.title || basename(written)).replace(/[[\]\n\r]/g, " ");
    const link = `[${safeTitle}](${pathToFileURL(written).href})`;
    if (parsed.json) {
      emitJson({
        ok: true,
        errors: [],
        warnings: result.warnings,
        htmlPath: written,
        link,
        bytes: result.stats.bytes,
        stats: result.stats,
      });
    } else {
      const kb = (result.stats.bytes / 1024).toFixed(1);
      io.stdout(`built ${written} (${kb} KB)\nlink: ${link}\n`);
      for (const w of result.warnings) io.stdout(`warn: ${w}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) {
      emitJson({ ok: false, errors: [message], warnings: [] });
    } else {
      io.stderr(`error: ${message}\n`);
    }
    return 1;
  }
}

declare const require: { main?: unknown } | undefined;
declare const module: unknown;
if (typeof require !== "undefined" && require.main === module) {
  if (parentPort) {
    // The app launches this same bundle as a short-lived worker for a single chat diagram.
    const port = parentPort;
    void renderChatDiagramRequest(workerData).then(
      result => port.postMessage(result),
      () => port.postMessage(null),
    );
  } else {
    void runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
  }
}
