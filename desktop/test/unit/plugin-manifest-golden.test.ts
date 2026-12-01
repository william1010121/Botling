// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  checkPlugin, contributionIssues, diskFolder, loadPlugin, MAX_IMAGE_BYTES, readKernelFields, readManifest,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stage(root: string, field: unknown) {
  if (!isRecord(field)) return;
  // Source package.json names built entry points. Materialize just the files the
  // install gate needs. Contribution discovery still reads the source folder.
  const { web, host, styles, claude, contributes } = field;
  const claudeManifest = typeof claude === "string" && claude && join(claude, ".claude-plugin/plugin.json");
  const styleFiles: unknown[] = Array.isArray(styles) ? styles : [];
  for (const file of [web, host, ...styleFiles, claudeManifest]) {
    if (typeof file !== "string" || !file) continue;
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  if (isRecord(contributes) && typeof contributes.components === "string" && contributes.components) {
    mkdirSync(join(root, contributes.components), { recursive: true });
  }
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
      stage(staged, raw.ccb);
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

const richCcb = () => ({
  name: "zz-p", version: "1.0.0", displayName: "ZZ", description: "d", license: "MIT", engines: { ccb: "^2.0.0" }, scripts: { build: "x", test: "y" },
  ccb: {
    permissions: ["files", "network"], web: "w.js", host: "h.js", claude: "claude", styles: ["s.css"], owns: ["note", "task"],
    contributes: {
      commands: [{ id: "zz-p.go", title: "Go", key: "Mod+G" },
        { id: "zz-p.two", title: "Two" }],
      settings: {
        a: { type: "boolean", title: "A", default: true, hidden: true },
        b: { type: "enum", title: "B", options: ["x", "y"], default: "x" },
        c: { type: "string", title: "C", default: "s", secret: true, env: "C_ENV" },
        d: { type: "number", title: "D", default: 3 },
      },
      components: "comps", componentTokens: { setting: "b", sets: { x: { "--ccb-a": "1", "--ccb-b": 1.4 }, y: { "--ccb-a": "2" } } }, panels: [{ id: "zz-p.panel", title: "P", icon: "i" }],
    },
  },
});
const richBotling = () => ({
  name: "zz-p", version: "1.0.0", displayName: "ZZ", publisher: "me", engines: { botling: "^3.0.0", ccb: "^2.0.0" }, ccb: { web: "w.js" },
  botling: {
    main: "h.js", chat: "w.js", ui: "w.js", styles: ["s.css"], capabilities: ["files"], activation: "startup", claude: "claude", kernel: 1,
    provides: { services: ["zz-p.svc", "zz-p.svc2"], slots: ["zz-p.slot"] }, requires: { services: ["a.b"] }, uses: { services: ["c.d", "a.b"] },
    contributes: {
      commands: [{ id: "zz-p.go", title: "Go", key: "Mod+G" }], keybindings: [{ command: "zz-p.go", key: "Mod+H" }], slash: [{ name: "go", about: "a", command: "zz-p.go" }],
      views: [{ id: "zz-p.v1", title: "V", icon: "i", where: "mainTab", forRole: "bots", chat: "float" },
        { id: "zz-p.v2", title: "W", where: "composerBar", width: 200 },
        { id: "zz-p.v3", title: "S", where: "settings.section", terms: "t", after: "a", link: "l" },
        { id: "zz-p.v4", title: "B", where: "bottomPanel", toggle: "zz-p.go" }],
      tiles: [{ id: "zz-p.t1", title: "T", sizes: ["2x1", "1x1"], surfaces: ["board", "pin"] },
        { id: "zz-p.t2", title: "T2" }], cards: [{ id: "zz-p.c1", title: "C" }], statusItems: [{ id: "zz-p.s1", where: "botRow" }],
      settings: { "zz-p.a": { type: "boolean", title: "A", default: false, options: ["a"], secret: false, env: "E", hidden: true } },
      menus: { "bot/context": [{ command: "zz-p.go", title: "Go", icon: "i", alt: "a", hint: "h", quick: true, locales: { fr: { title: "Aller", alt: "a", hint: "h" } } }], "browser/tab": { command: "zz-p.go", when: { scheme: "https", ext: ["html"], host: "a.com" } }, "message/preview": { command: "zz-p.go", quick: true } },
      hooks: ["beforeSend", "toolCall"], routines: [{ id: "zz-p.r", cron: "* * * * *", command: "zz-p.go" }], replyTags: [{ tag: "deploy-status" }],
      promptSlots: [{ id: "zz-p.p1", slot: "reply.output", line: "a line", roles: ["main", "bot"], engines: ["claude", "codex"], requires: ["components"], skill: "zz-p:s1", command: "zz-p.go" }],
      promptSections: [{ id: "zz-p.ps", text: "old text\nmore", after: "show", roles: ["manager"], command: "zz-p.go" }],
      agentCommands: [{ id: "zz-p.ac", script: "./s.sh", flag: "--build-report", docs: "d.md" }], skills: "skills", agents: "agents", mcp: ".mcp.json", components: "comps",
    },
  },
});
const FUZZ_VALUES: unknown[] = [null, true, false, 0, 1, -1, 1.5, "__INF__", "", "x", " ", "../x", "/abs", "a/../b", [], [null], ["a"], [1], ["main", "bogus"], {}, { a: 1 }, { sets: {} }, { setting: "s", sets: { a: { x: 1 } } }, 1e21];

// Use all values from the review's differential corpus on the guarded paths.
const ccbPaths: Field[][] = [
  ["scripts", "build"], ["ccb", "styles", 0], ["ccb", "owns"],
  ["ccb", "contributes", "componentTokens"],
  ["ccb", "contributes", "componentTokens", "sets", "x", "--ccb-b"],
  ["ccb", "contributes", "settings", "d", "default"],
];
const contributionPaths: Field[][] = [
  ["commands", 0, "key"], ["views", 1, "width"], ["tiles", 0, "sizes"], ["tiles", 0, "surfaces"], ["tiles"],
  ["settings", "zz-p.a", "secret"], ["settings", "zz-p.a", "options"], ["menus"],
  ["menus", "bot/context", 0, "quick"], ["menus", "message/preview"], ["hooks", 0],
  ["replyTags", 0, "tag"], ["promptSlots", 0, "roles"], ["promptSlots", 0, "engines"],
  ["promptSlots", 0, "skill"], ["promptSections", 0, "roles"], ["skills"],
];

function guardsGolden(): string {
  const root = mkdtempSync(join(tmpdir(), "plugin-manifest-guards-"));
  try {
    const staged = join(root, "plugin");
    mkdirSync(staged);
    stage(staged, richCcb().ccb);
    writeFileSync(join(root, "x"), "");
    const disk = diskFolder(staged);
    // Paths the fixture can see without creating a real absolute or out-of-root skill.
    const skillFiles = new Set(["skills/s1/SKILL.md", "claude/skills/s2/SKILL.md", "/abs/s1/SKILL.md", "../x/s1/SKILL.md"]);
    const folder = { ...disk, exists: (path: string) => skillFiles.has(path) || disk.exists(path) };
    const read = (value: unknown) => {
      const json = JSON.stringify(value).replaceAll('"__INF__"', "1e999");
      writeFileSync(join(staged, "package.json"), json);
      const raw: unknown = JSON.parse(json);
      const result = {
        install: loadPlugin(staged, "builtIn"),
        report: contributionIssues(staged),
        manifest: readManifest(raw, folder),
        kernel: readKernelFields(raw, true),
      };
      // Preserve the distinction between a missing property and own undefined,
      // and between a JSON null and a parsed nonfinite number.
      return JSON.parse(JSON.stringify(result, (_key, item: unknown) => {
        if (item === undefined) return "$undefined";
        return typeof item === "number" && !Number.isFinite(item) ? `$${item}` : item;
      })) as Record<string, unknown>;
    };

    const outputs: unknown[] = [];
    const outputIds = new Map<string, number>();
    const outputId = (value: unknown): number => {
      const signature = JSON.stringify(value);
      const existing = outputIds.get(signature);
      if (existing !== undefined) return existing;
      const id = outputs.length;
      outputIds.set(signature, id);
      outputs.push(value);
      return id;
    };
    const rows: unknown[] = [null, [], true].map((value) => ({ value, result: outputId(read(value)) }));
    const ownNames = ["note", "note", "../x", 5, null, "a/b", "a".repeat(200), "a".repeat(201)];
    for (const [name, seed, paths] of [
      ["ccb", richCcb(), ccbPaths],
      ["botling", richBotling(), [
        ["botling", "activation"], ["botling", "provides", "services", 0],
        ...contributionPaths.map((path) => ["botling", "contributes", ...path]),
      ] as Field[][]],
    ] as const) {
      const baseline = read(seed);
      rows.push({ name, baseline: outputId(baseline) });
      for (const path of paths) {
        const key = path.at(-1);
        const extras = key === "owns" ? [ownNames]
          : key === "width" ? [79, 80, 80.5, 480, 481]
          : path.includes("replyTags") ? ["constructor"]
          : path.includes("tiles") && key === "sizes" ? [["2x1", "9x9"]]
          : key === "tiles" ? [[
            { id: "zz-p.t", title: "Bad", sizes: ["2x1", "9x9"] },
            { id: "zz-p.t", title: "Good", sizes: ["2x1"] },
          ]]
          : path.includes("services") ? ["a".repeat(201)]
          : [];
        const inputs = [...FUZZ_VALUES, ...extras].map((value) => ({ value }));
        const outcomes = new Map<string, { input: unknown[]; result: Record<string, number> }>();
        for (const change of [...inputs, null]) {
          const actual = read(mutate(seed, path, change));
          const delta = Object.fromEntries(Object.entries(actual)
            .filter(([key, output]) => JSON.stringify(output) !== JSON.stringify(baseline[key]))
            .map(([key, output]) => [key, outputId(output)]));
          const signature = JSON.stringify(delta);
          const group = outcomes.get(signature) ?? { input: [], result: delta };
          group.input.push(change ?? "removed");
          outcomes.set(signature, group);
        }
        rows.push({ path, outcomes: [...outcomes.values()] });
      }
    }
    // Intern repeated results by value so each distinct reader output is present once.
    const lines = (items: unknown[]) => items.map((item) => `    ${JSON.stringify(item)}`).join(",\n");
    return `{\n  "outputs": [\n${lines(outputs)}\n  ],\n  "rows": [\n${lines(rows)}\n  ]\n}\n`;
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

it("matches the pre-Zod install and contribution guards for rich manifests", async () => {
  await expect(guardsGolden()).toMatchFileSnapshot("../golden/manifest-guards.json");
});

it("discards prototype keys in installed settings and component token sets", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-manifest-prototype-"));
  try {
    const raw = {
      name: "sample", version: "1.0.0", engines: { ccb: "^2.0.0" },
      ccb: {
        contributes: {
          settings: { ["__proto__"]: { type: "string", title: "Ignored" }, tone: { type: "string", title: "Tone" } },
          componentTokens: { setting: "tone", sets: { ["__proto__"]: { color: "ignored" }, plain: { color: "blue" } } },
        },
      },
    };
    writeFileSync(join(root, "package.json"), JSON.stringify(raw));
    const loaded = loadPlugin(root);
    if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
    const { settings, componentTokens } = loaded.manifest.ccb!.contributes!;
    expect(Object.hasOwn(settings!, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(settings)).toBe(Object.prototype);
    expect(settings!.tone).toEqual({ type: "string", title: "Tone" });
    const sets = componentTokens!.sets;
    expect(Object.hasOwn(sets, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(sets)).toBe(Object.prototype);
    expect(sets.plain).toEqual({ color: "blue" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps the first ten menu locales and truncates each translated field to 400 characters", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-manifest-locales-"));
  try {
    const text = "界".repeat(400);
    const names = Array.from({ length: 11 }, (_, index) => `lang-${index}`);
    const locales = Object.fromEntries(names.map((name) => [name, { title: text + "甲", alt: text + "乙", hint: text + "丙" }]));
    const raw = { name: "sample", version: "1.0.0", botling: { contributes: { menus: { "bot/context": { command: "sample.go", locales } } } } };
    const result = readManifest(raw, diskFolder(root));
    expect(result.problems).toEqual([]);
    expect(result.contributions).toStrictEqual([{
      kind: "menu", plugin: "sample", menu: "bot/context", command: "sample.go",
      locales: Object.fromEntries(names.slice(0, 10).map((name) => [name, { title: text, alt: text, hint: text }])),
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reads manifest fields declared on the object itself", () => {
  const folder = { exists: () => false, read: () => null, list: () => [] };
  const raw = { name: "sample", version: "1.0.0" };
  const inherited = (prototype: object, fields: object = {}): object => Object.assign(Object.create(prototype), fields);
  expect(readManifest(inherited({ botling: {}, ccb: {} }, raw), folder).format).toBeNull();
  const inheritedField = inherited({ activation: "startup", contributes: { hooks: ["beforeSend"] } });
  const withField = readManifest({ ...raw, botling: inheritedField }, folder);
  expect(withField.activation).toBe("lazy");
  expect(withField.contributions).toEqual([]);

  const type = inherited({ main: "host.mjs", styles: ["style.css"], capabilities: ["files"] }, {
    contributes: inherited({
      commands: [{ id: "sample.go", title: "Go" }],
      skills: "skills",
      settings: { "sample.setting": { type: "string", title: "Setting" } },
      menus: { "bot/context": { command: "sample.go" } },
      hooks: ["toolCall"],
    }, { slash: [inherited({ about: "Inherited" }, { name: "go" })] }),
  });
  const withType = readManifest({ ...raw, botling: type }, folder);
  expect(withType.main).toBeUndefined();
  expect(withType.styles).toEqual([]);
  expect(withType.capabilities).toEqual([]);
  expect(withType.contributions).toEqual([]);
  expect(withType.problems).toEqual(["contributes.slash.0 is missing about."]);

  const groups = inherited({ uses: { services: ["sample.inherited"] } }, {
    kernel: 1,
    provides: inherited({ services: ["sample.inherited"] }, { slots: ["sample.slot"] }),
  });
  expect(readKernelFields({ ...raw, botling: groups }, true)).toEqual({
    fields: { kernel: 1, provides: { services: [], slots: ["sample.slot"] }, requires: { services: [] }, uses: { services: [] } },
    problems: [],
  });
});
