import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pilotFrameScheme, pilotHtmlScheme, pilotOrigin, pilotPage } from "../../contract/pilot-wire";

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "base-uri 'none'", "form-action 'none'",
  "img-src data:", "frame-ancestors 'none'", `frame-src ${pilotFrameScheme}: ${pilotHtmlScheme}:`,
].join("; ");
const shell = new Map([
  [pilotPage, { bundled: "index.html", override: "index.html", type: "text/html" }],
  [pilotOrigin + "/index.js", { bundled: "index.js", override: "pilot.js", type: "text/javascript" }],
  [pilotOrigin + "/index.css", { bundled: "index.css", override: "pilot.css", type: "text/css" }],
]);
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

function checkedDirectory(path: string, privateRoot: boolean) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0 ||
      (privateRoot && (info.mode & 0o7777) !== 0o700) || realpathSync.native(path) !== path) {
    throw new Error("Unsafe Pilot override directory.");
  }
  return info;
}

function withOverrideFile<T>(path: string, use: (fd: number) => T): T {
  const before = lstatSync(path);
  if (!before.isFile() || realpathSync.native(path) !== path) throw new Error("Unsafe Pilot override file.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.uid !== process.getuid?.() || (opened.mode & 0o022) !== 0 || !sameFile(before, opened)) {
      throw new Error("Unsafe Pilot override file.");
    }
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

export function pilotCoreOverride(profile: string): string | undefined {
  const root = join(profile, "core-override");
  const entry = join(root, "src", "daemon.ts");
  try {
    const before = checkedDirectory(root, true);
    const src = checkedDirectory(dirname(entry), false);
    return withOverrideFile(entry, () =>
      sameFile(before, checkedDirectory(root, true)) && sameFile(src, checkedDirectory(dirname(entry), false)) ? entry : undefined);
  } catch {
    return undefined;
  }
}

function readOverrides(root: string) {
  try {
    const before = checkedDirectory(root, true);
    const overrides = new Map([...shell].map(([url, { override }]) => {
      const path = join(root, override);
      return [url, withOverrideFile(path, (fd) => {
        if (!sameFile(before, checkedDirectory(root, true))) throw new Error("Pilot override directory changed.");
        return readFileSync(fd);
      })] as const;
    }));
    if (sameFile(before, checkedDirectory(root, true))) return overrides;
  } catch {
    // Use the complete bundled shell when an override is missing or unsafe.
    return undefined;
  }
}

export function pilotShellAssets(bundledDir: string, overrideDir?: string) {
  let overrides: ReturnType<typeof readOverrides>;
  const refresh = () => { overrides = overrideDir ? readOverrides(overrideDir) : undefined; };
  refresh();
  return {
    refresh,
    async serve(request: Request): Promise<Response | undefined> {
      const asset = request.method === "GET" ? shell.get(request.url) : undefined;
      if (!asset) return;
      const body = overrides?.get(request.url) ?? await readFile(join(bundledDir, asset.bundled));
      return new Response(new Uint8Array(body), {
        headers: { "Content-Type": asset.type, "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff" },
      });
    },
  };
}
