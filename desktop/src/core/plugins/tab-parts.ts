import { normalize, relative } from "node:path";
import { ofKind } from "./contributions";
import { readManifest } from "./manifest";
import type { HostSpec } from "./registry";
import { readPluginSnapshot } from "./snapshot";

export function tabPartRevision(folder: string): string | undefined {
  try { return readPluginSnapshot(folder, true).codeHash; }
  catch { return undefined; }
}

/** The tool declaration and its program part must come from the same approved package bytes. */
export function tabPartDeclarations(spec: HostSpec, folder: string, snapshot: ReturnType<typeof readPluginSnapshot>) {
  const raw = snapshot.files.find(file => file.rel === "package.json");
  if (!raw) throw new Error("Missing manifest.");
  const declared = readManifest(JSON.parse(raw.data.toString("utf8")), { exists: () => false, read: () => null, list: () => [] });
  if (declared.name !== spec.name || !declared.capabilities.includes("tools") ||
      !declared.main || normalize(declared.main) !== relative(folder, spec.main)) throw new Error("Plugin manifest changed.");
  return { revision: snapshot.codeHash, tools: ofKind(declared.contributions, "tool") };
}
