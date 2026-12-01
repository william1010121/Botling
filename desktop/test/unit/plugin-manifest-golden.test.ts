// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  checkPlugin, diskFolder, loadPlugin, MAX_IMAGE_BYTES, readKernelFields, readManifest,
  type PluginManifest,
} from "../../src/core/plugins/manifest";
import { SLOT_CAPS } from "../../src/core/prompt-arch/schema";
import { desktop } from "../helpers";

type Field = string | number;

function* fields(value: unknown, parent: Field[] = []): Generator<{ path: Field[]; wrong: unknown }> {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const path = [...parent, Array.isArray(value) ? Number(key) : key];
    yield { path, wrong: typeof child === "boolean" ? "wrong" : false };
    yield* fields(child, path);
  }
}

function mutate(raw: Record<string, unknown>, path: Field[], change: { value: unknown } | null) {
  const copy = structuredClone(raw);
  let parent = copy;
  for (const step of path.slice(0, -1)) {
    if (!Object.hasOwn(parent, step)) throw new Error("Missing mutation parent");
    parent = parent[step] as Record<string, unknown>;
  }
  const key = path.at(-1)!;
  if (change) parent[key] = change.value;
  else if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
  return copy;
}

function stage(root: string, field: PluginManifest["ccb"]) {
  // Source package.json names built entry points. Materialize just the files the
  // install gate needs. Contribution discovery still reads the source folder.
  for (const file of [field?.web, field?.host, ...field?.styles ?? [], field?.claude && join(field.claude, ".claude-plugin/plugin.json")]) {
    if (!file) continue;
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  if (field?.contributes?.components) mkdirSync(join(root, field.contributes.components), { recursive: true });
}

export function manifestGolden(desktopFolder: string) {
  const builtIns = join(desktopFolder, "builtin-plugins");
  const names = readdirSync(builtIns).sort().filter((name) => existsSync(join(builtIns, name, "package.json")));
  const root = mkdtempSync(join(tmpdir(), "plugin-manifest-golden-"));
  try {
    return Object.fromEntries(names.map((name) => {
      const source = join(builtIns, name);
      const folder = diskFolder(source);
      const raw = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as Record<string, unknown>;
      const staged = join(root, name);
      mkdirSync(staged);
      stage(staged, raw.ccb as PluginManifest["ccb"]);
      const write = (value: unknown) => writeFileSync(join(staged, "package.json"), JSON.stringify(value));
      const problems = (value: unknown) => {
        write(value);
        const { problems, warnings } = readManifest(value, folder);
        return [checkPlugin(staged, "builtIn"), problems, warnings, readKernelFields(value, true).problems];
      };
      const baseline = problems(raw);
      const parsed = { install: loadPlugin(staged, "builtIn"), manifest: readManifest(raw, folder), kernel: readKernelFields(raw, true) };
      if (!parsed.install.ok) throw new Error(`${name}: ${parsed.install.problems.join(", ")}`);
      const errors = [];
      let cases = 0;
      for (const { path, wrong } of fields(raw)) {
        for (const [change, input] of [["wrong type", { value: wrong }], ["null", { value: null }], ["removed", null]] as const) {
          const actual = problems(mutate(raw, path, input));
          if (JSON.stringify(actual) !== JSON.stringify(baseline)) errors.push({ path, change, errors: actual });
          cases++;
        }
      }
      return [name, { parsed, baseline, cases, errors }];
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("preserves the parsed built-ins and exact diagnostics from isolated field changes", async () => {
  await expect(JSON.stringify(manifestGolden(desktop), null, 2)).toMatchFileSnapshot("../golden/manifest-errors.json");
});

it("keeps the image and prompt slot caps at their exact boundaries", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-manifest-limits-"));
  try {
    const slot = "reply.output";
    const raw = {
      name: "cap-test", version: "1.0.0", engines: { ccb: "^2.0.0" },
      ccb: { contributes: { promptSlots: [{ id: "cap-test.line", slot, line: "界".repeat(SLOT_CAPS[slot].entry) }] } },
    };
    const folder = diskFolder(root);
    writeFileSync(join(root, "package.json"), JSON.stringify(raw));
    writeFileSync(join(root, "icon.png"), Buffer.alloc(MAX_IMAGE_BYTES));
    expect(checkPlugin(root)).toEqual([]);
    expect(readManifest(raw, folder).contributions).toHaveLength(1);
    expect(readManifest(raw, folder).problems).toEqual([]);
    writeFileSync(join(root, "icon.png"), Buffer.alloc(MAX_IMAGE_BYTES + 1));
    expect(checkPlugin(root)).toEqual(['Image "icon.png" is 512 KB; the limit is 512 KB.']);
    raw.ccb.contributes.promptSlots[0]!.line += "界";
    expect(readManifest(raw, folder).contributions).toEqual([]);
    expect(readManifest(raw, folder).problems).toEqual([
      `Prompt slot "cap-test.line": its line is ${SLOT_CAPS[slot].entry + 1} characters; slot ${slot} takes at most ${SLOT_CAPS[slot].entry}. Keep the line short and put the detail in the plugin's skill.`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("ignores unknown fields on known objects and diagnoses unknown menu slots", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-manifest-unknown-"));
  try {
    const raw = {
      name: "sample", version: "1.0.0", engines: { ccb: "^2.0.0" }, metadata: { label: "ignored" },
      ccb: {
        metadata: "ignored",
        contributes: {
          commands: [{ id: "sample.go", title: "Go", metadata: "ignored" }],
          menus: { "bot/context": { command: "sample.go", metadata: "ignored" }, other: { command: "sample.go" } },
        },
      },
    };
    writeFileSync(join(root, "package.json"), JSON.stringify(raw));
    expect(loadPlugin(root)).toStrictEqual({
      ok: true,
      manifest: {
        name: "sample", version: "1.0.0", engines: { ccb: "^2.0.0" },
        ccb: { contributes: { commands: [{ id: "sample.go", title: "Go" }] } },
      },
    });
    const result = readManifest(raw, diskFolder(root));
    expect(result.contributions).toStrictEqual([
      { kind: "command", plugin: "sample", id: "sample.go", title: "Go" },
      { kind: "menu", plugin: "sample", menu: "bot/context", command: "sample.go" },
    ]);
    expect(result.problems).toEqual([
      'Menu "other" is not one of message/context, bot/context, composer/plus, commandPalette, message/preview, browser/tab, chat/link (skipped; the rest of the plugin loads).',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
