// The real `exec` of the leftover sweep (process/leftovers.ts) over a faked `execFile`: what it does with a ps or lsof
// that ended in an error.
import { describe, expect, it, vi } from "vitest";
import { listLeftovers, MARK_ENV } from "../../src/core/process/leftovers";

type Answer = { error?: object; stdout: string };
const runs = vi.hoisted(() => ({ answer: (_kind: string): Answer => ({ stdout: "" }) }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: (file: string, args: string[], _options: unknown, done: (error: object | null, stdout: string) => void) => {
    const kind = file === "lsof" ? "lsof" : args[0] === "-axww" ? "list" : args[0] === "-axEww" ? "marks" : "names";
    queueMicrotask(() => { const { error = null, stdout } = runs.answer(kind); done(error, stdout); });
    return { unref() {} };
  },
}));

// One orphaned, marked process whose output pipe has no reader: it is ended when every answer is whole.
const whole: Record<string, string> = {
  list: `100 1 100 ${process.getuid?.() ?? -1} Thu Dec 24 19:07:33 2026 node server.js\n`,
  marks: `100 node server.js ${MARK_ENV}=t.w1\n`,
  lsof: "p100\nf1\ntPIPE\nn\n",
  names: "100 node\n",
};
const ended = (kind: string, error?: object) => {
  runs.answer = (asked) => ({ stdout: whole[asked]!, ...(asked === kind && error ? { error } : {}) });
  return listLeftovers({ mine: (mark) => mark === "t.w1", liveGroups: () => [] }).then((found) => found.end.map((p) => p.pid));
};
const KILLED = { killed: true, signal: "SIGKILL" };
const OVER = { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" };

describe("a ps or lsof that ended in an error", () => {
  it("counts when it only exited 1 with its output", async () => {
    expect(await ended("lsof", { code: 1 })).toEqual([100]);
  });
  it.each([["timed out", KILLED], ["said too much", OVER]])("ends nothing when lsof %s", async (_, error) => {
    expect(await ended("lsof", error)).toEqual([]);
  });
  it.each([["timed out", KILLED], ["said too much", OVER]])("takes nothing from a ps that %s", async (_, error) => {
    await expect(ended("list", error)).rejects.toBeTruthy();
    await expect(ended("marks", error)).rejects.toBeTruthy();
  });
});
