// app_routines for every engine (2026-11-11, the user: "開成一個 tool 給他"): Claude's and Antigravity's coordinators get
// the same tool Codex has, with the same words and schema, served by the same store (`appRoutinesCall`). Workers never get it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { appRoutinesCall, ScheduledRoutineStore } from "../../src/core/routines";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-app-routines-")); dirs.push(dir); return dir; };

describe("app_routines in the registry", () => {
  it("is one tool for Antigravity and Codex byte for byte; Claude's differs only by the routines detail appended to its description", () => {
    const of = (provider: "claude" | "agy" | "codex") => appTools(provider).find((tool) => tool.name === "app_routines")!;
    const [claude, agy, codex] = [of("claude"), of("agy"), of("codex")];
    expect(codex).toBeDefined();
    expect(agy).toEqual(codex);
    // Claude's description = the shared one + " " + ROUTINES_DETAIL (the detail the v2 prompt layout leaves out of the prompt).
    expect(claude.description.startsWith(`${codex.description} `)).toBe(true);
    expect(claude.description.slice(codex.description.length + 1)).toContain(".bot/routines.cron");
    expect({ ...claude, description: "" }).toEqual({ ...codex, description: "" });
    expect(claude.inputSchema).toEqual(codex.inputSchema);
    expect((claude.inputSchema.properties as Record<string, { enum?: string[] }>).kind.enum).toEqual(["once", "recurring", "watch", "wait"]);
  });
  it("is never a worker's tool", () => {
    for (const provider of ["claude", "agy", "codex"] as const) expect(workerAppTools(provider).map((tool) => tool.name)).not.toContain("app_routines");
  });
});

describe("appRoutinesCall", () => {
  it("creates, lists and cancels through the bot's store, and is idempotent by request_id", () => {
    const dir = temp(), file = join(dir, "scheduled-routines.json");
    writeFileSync(join(dir, "routines.cron"), "0 9 * * * Morning: say hi\n");
    const create = { operation: "create", kind: "recurring", cron: "0 8 * * *", timezone: "UTC", task: "News: read the news", request_id: "r1" };
    const first = appRoutinesCall(file, create), again = appRoutinesCall(file, create);
    expect(first.success).toBe(true);
    const id = (first.payload as { id: string }).id;
    expect((again.payload as { id: string }).id).toBe(id);
    const listed = appRoutinesCall(file, { operation: "list" }).payload as { routines: { id: string; kind: string }[] };
    expect(listed.routines.map((routine) => routine.kind)).toEqual(["recurring", "legacy_recurring"]);
    expect(appRoutinesCall(file, { operation: "cancel", id }).success).toBe(true);
  });
  it("keeps the authenticated creator across retries and refuses invalid stored engines", () => {
    const file = join(temp(), "scheduled-routines.json");
    const store = new ScheduledRoutineStore(file);
    const args = { operation: "create", kind: "recurring", cron: "0 8 * * *", task: "Example", request_id: "r", creatorEngine: "codex" };
    expect(appRoutinesCall(file, args, "agy").success).toBe(true);
    expect(appRoutinesCall(file, args, "claude").success).toBe(true);
    const rows = store.load();
    expect(rows).toMatchObject([{ creatorEngine: "agy" }]);
    writeFileSync(file, JSON.stringify({ version: 1, routines: [{ ...rows[0], creatorEngine: "unrecognized" }] }));
    expect(() => store.load()).toThrow("Invalid routine state");
  });

  it("gives the store's words as an error, and says so when there is no store", () => {
    const file = join(temp(), "scheduled-routines.json");
    expect(appRoutinesCall(file, { operation: "create", kind: "once", task: "x", request_id: "r" })).toMatchObject({ success: false, payload: { error: expect.any(String) } });
    expect(appRoutinesCall(null, { operation: "list" })).toEqual({ success: false, payload: { error: expect.stringContaining("Routine storage is unavailable for this session") } });
  });
});
