// Live sources, the pure and I/O parts (contract/live-source.ts, core/live-sources/progress.ts, fetch.ts): what a source
// text may be (no ssh option or shell injection), how progress is read from a tail, and how a tail is read (one opened
// descriptor locally; a fake `ssh` that logs its argv remotely). Nothing here opens a network connection.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { liveApprovalCommand, LIVE_TAIL_BYTES, parseLiveSource } from "../../src/contract/live-source";
import { localPath, readFileTail, readSource, remoteTailCommand, sshTail, sshTailArgv } from "../../src/core/live-sources/fetch";
import { cleanLine, jsonObject, percentLine, readProgress, stepsLine, tqdmLine } from "../../src/core/live-sources/progress";
import { FIXED_OPTIONS } from "../../src/server/satellites/ssh";
import { LiveSources } from "../../src/core/live-sources/service";
import { tempDir, until } from "../helpers";

describe("parseLiveSource", () => {
  it("reads ssh:<host>:<path>, user@host, and a local path", () => {
    expect(parseLiveSource("ssh:howard-32:~/runs/3537/train.log")).toEqual({ kind: "ssh", host: "howard-32", path: "~/runs/3537/train.log" });
    expect(parseLiveSource("ssh:me@gpu.lab_1:/data/a b/log.txt")).toEqual({ kind: "ssh", host: "me@gpu.lab_1", path: "/data/a b/log.txt" });
    expect(parseLiveSource("ssh:h:/a:b")).toEqual({ kind: "ssh", host: "h", path: "/a:b" });
    expect(parseLiveSource("runs/train.log")).toEqual({ kind: "file", path: "runs/train.log" });
    expect(parseLiveSource("/abs/x.json")).toEqual({ kind: "file", path: "/abs/x.json" });
  });

  it.each([
    "ssh:-oProxyCommand=touch_x:/a", "ssh:-p:/a", "ssh:me@-oX:/a", "ssh:-me@h:/a", "ssh:.hidden:/a", "ssh:h;rm:/a", "ssh:h$(id):/a",
    "ssh:h%h:/a", "ssh:h h:/a", "ssh::/a", "ssh:h`id`:/a", "ssh:a@b@c:/a", "ssh:h/x:/a", "ssh:h", "ssh:h:", "ssh:h:~",
  ])("refuses the source %j", (text) => {
    expect(() => parseLiveSource(text)).toThrow();
  });

  it("refuses control characters, padding, empty and over-long text", () => {
    for (const text of ["a\nb", "ssh:h:/a\u0000", "ssh:h:/a\rb", "a\u001b[0m", " a", "a ", "", "   ", "x".repeat(1025)]) expect(() => parseLiveSource(text), JSON.stringify(text)).toThrow();
    expect(parseLiveSource("x".repeat(1024)).kind).toBe("file");
  });

  it("asks per host with a key that, run as a command, does nothing", () => {
    expect(liveApprovalCommand("howard-32")).toBe(`# Botling live source: ssh howard-32 tail -c ${LIVE_TAIL_BYTES} (read only)`);
    expect(liveApprovalCommand("a")).not.toBe(liveApprovalCommand("b"));
  });
});

describe("the remote command and argv", () => {
  it("quotes the path as one word, and reads ~/ from the remote $HOME", () => {
    expect(remoteTailCommand("/a b/x'y.log")).toBe(`tail -c ${LIVE_TAIL_BYTES} -- '/a b/x'\\''y.log'`);
    expect(remoteTailCommand("~/runs/$(rm -rf ~)/t.log")).toBe(`tail -c ${LIVE_TAIL_BYTES} -- "$HOME"/'runs/$(rm -rf ~)/t.log'`);
    expect(() => remoteTailCommand("/a\0b")).toThrow();
    // What sh makes of it: the very path, never a command.
    const word = remoteTailCommand("/tmp/$(echo hi);`id`'x").replace(/^tail -c \d+ -- /, "");
    expect(execFileSync("/bin/sh", ["-c", `printf %s ${word}`]).toString()).toBe("/tmp/$(echo hi);`id`'x");
  });

  it("puts the fixed options first and the host right after --, then the one remote command", () => {
    const argv = sshTailArgv("howard-32", "/x.log");
    expect(argv.slice(0, FIXED_OPTIONS.length)).toEqual([...FIXED_OPTIONS]);
    expect(argv).toContain("BatchMode=yes");
    expect(argv.slice(-3)).toEqual(["--", "howard-32", remoteTailCommand("/x.log")]);
    expect(argv.indexOf("--")).toBe(argv.length - 3);
  });
});

describe("readProgress", () => {
  it("reads steps x/y, with commas and `of`", () => {
    expect(stepsLine("step 41200/100000 loss=0.31")).toMatchObject({ kind: "steps", current: 41200, total: 100000, percent: 41.2 });
    expect(stepsLine("it 41,200 / 100,000")).toMatchObject({ current: 41200, total: 100000 });
    expect(stepsLine("epoch 3 of 10")).toMatchObject({ current: 3, total: 10, percent: 30 });
    expect(stepsLine("epoch 3/10 step 400/1000")).toMatchObject({ current: 400, total: 1000 });
  });

  it("does not take a date, a path, a version, or a count past its total for steps", () => {
    for (const line of ["2026/12/15 10:00 started", "/data/12/15/run", "v1.2/3", "12/5 done", "0/0", "ratio 3/4.5", "[12/15 10:23:45] Loading data", "12/15 9:05 started"]) expect(stepsLine(line), line).toBeNull();
    // A bracketed pair that may be a date loses to a bare one, but still counts alone (`Epoch [3/10]`).
    expect(stepsLine("checkpoint 3 of 10 saved (12/15)")).toMatchObject({ current: 3, total: 10 });
    expect(stepsLine("Epoch [3/10], Step [100/600]")).toMatchObject({ current: 100, total: 600 });
  });

  it("reads a percent (the last one up to 100)", () => {
    expect(percentLine("done 41.25% of data")).toMatchObject({ kind: "percent", percent: 41.3 });
    expect(percentLine("150% then 20%")).toMatchObject({ percent: 20 });
    expect(percentLine("141%")).toBeNull();
  });

  it("reads a tqdm bar with its time and rate", () => {
    expect(tqdmLine("Epoch 3:  41%|████      | 41200/100000 [12:34<18:00, 54.6it/s]")).toEqual({
      kind: "tqdm", current: 41200, total: 100000, percent: 41.2, detail: "12:34<18:00, 54.6it/s",
    });
    expect(tqdmLine(" 41%|####  | 41.2k/100k [01:00<02:00, 3.1kit/s]")).toMatchObject({ current: 41200, total: 100000, percent: 41.2 });
  });

  it("reads obvious JSON keys", () => {
    expect(jsonObject({ step: 50, total: 200, loss: 0.123456 })).toEqual({ kind: "json", current: 50, total: 200, percent: 25, detail: "loss 0.1235" });
    expect(jsonObject({ progress: 0.5, epoch: 2 })).toMatchObject({ percent: 50, detail: "epoch 2" });
    expect(jsonObject({ progress: 73 })).toMatchObject({ percent: 73 });
    expect(jsonObject({ loss: 1 })).toMatchObject({ percent: null, detail: "loss 1" });
    expect(jsonObject({ name: "x" })).toBeNull();
    expect(jsonObject([1, 2])).toBeNull();
    expect(jsonObject(JSON.parse('{"__proto__": {"step": 5}, "total": 9}'))).toBeNull();
  });

  it("takes the newest line that says something, and keeps the last two lines", () => {
    const log = "step 10/100\nsaving checkpoint\n\x1b[32mwrote ckpt-10\x1b[0m\n";
    expect(readProgress(log)).toEqual({ kind: "steps", current: 10, total: 100, percent: 10, detail: "step 10/100", lines: ["saving checkpoint", "wrote ckpt-10"] });
    expect(readProgress('{"step": 1, "total": 4}\n{"step": 3, "total": 4}\n').percent).toBe(75);
    expect(readProgress('{\n  "progress": 0.25\n}\n')).toMatchObject({ kind: "json", percent: 25 });
    // tqdm rewrites its line with \r: the last state counts.
    expect(readProgress("  1%|  | 1/100 [00:01<01:39]\r 57%|###| 57/100 [00:57<00:43]")).toMatchObject({ kind: "tqdm", current: 57 });
  });

  it("falls back to the last two lines, cleaned", () => {
    expect(readProgress("starting\nloading data\x07\nwarming up\n\n")).toEqual({ kind: "tail", current: null, total: null, percent: null, detail: null, lines: ["loading data", "warming up"] });
    expect(readProgress("")).toEqual({ kind: "tail", current: null, total: null, percent: null, detail: null, lines: [] });
    expect(cleanLine("a".repeat(300)).length).toBe(200);
  });
});

describe("a local file's tail", () => {
  it("reads the end of a file from its next whole line, and a relative path from the bot's folder", () => {
    const dir = tempDir("live-local");
    const file = join(dir, "train.log");
    writeFileSync(file, "x".repeat(LIVE_TAIL_BYTES) + "\nstep 5/10\n");
    expect(readFileTail(file)).toBe("step 5/10\n");
    writeFileSync(file, "step 1/2\n");
    expect(readFileTail(file)).toBe("step 1/2\n");
    expect(localPath("train.log", dir)).toBe(file);
    expect(localPath("/abs", dir)).toBe("/abs");
    symlinkSync(file, join(dir, "latest.log"));
    expect(readFileTail(join(dir, "latest.log"))).toBe("step 1/2\n");
  });

  it("refuses a folder, a FIFO (without blocking) and a missing file", () => {
    const dir = tempDir("live-local-bad");
    expect(() => readFileTail(dir)).toThrow("Not a regular file.");
    const fifo = join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    expect(() => readFileTail(fifo)).toThrow("Not a regular file.");
    expect(() => readFileTail(join(dir, "none"))).toThrow("not there");
  });
});

/**
 * A fake ssh that logs its argv (one per line) and prints the file `out`, or fails/sleeps as told. `sleep` leaves a
 * background grandchild (its pid in `pid`), as a real ssh's ProxyCommand or ControlMaster can: only ending the whole
 * process group ends it, not a signal to the ssh alone.
 */
function fakeSsh(mode: "ok" | "fail" | "sleep" | "flood" = "ok") {
  const dir = tempDir("live-ssh");
  const log = join(dir, "argv");
  const out = join(dir, "out");
  const pid = join(dir, "pid");
  const body = {
    ok: `cat ${JSON.stringify(out)}`,
    fail: `echo "line one" >&2; echo "ssh: Could not resolve hostname howard-32" >&2; exit 255`,
    sleep: `sleep 30 >/dev/null 2>&1 &\necho $! > ${JSON.stringify(pid)}\nwait`,
    flood: `head -c ${LIVE_TAIL_BYTES + 10_000} /dev/zero`,
  }[mode];
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(log)}; done\n${body}\n`, { mode: 0o755 });
  return { ssh, log, out, pid, argv: () => existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : null };
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};

/** The fake ssh's background grandchild: started, and then gone (else it is killed here and the test fails). */
async function grandchild(fake: ReturnType<typeof fakeSsh>) {
  const pid = await until(() => existsSync(fake.pid) ? Number(readFileSync(fake.pid, "utf8").trim()) || null : null, { what: "the fake ssh's grandchild" });
  return {
    pid,
    gone: async () => {
      try { await until(() => !alive(pid), { timeout: 3_000, what: `pid ${pid} to end` }); }
      finally { if (alive(pid)) process.kill(pid, "SIGKILL"); }
    },
  };
}

describe("an ssh tail (fake ssh)", () => {
  it("passes the argv, and answers what the remote printed", async () => {
    const fake = fakeSsh();
    writeFileSync(fake.out, "step 7/9\n");
    expect(await sshTail("howard-32", "~/r/t.log", { ssh: fake.ssh })).toBe("step 7/9\n");
    expect(fake.argv()).toEqual(sshTailArgv("howard-32", "~/r/t.log"));
  });

  it("says why it failed in one clean line", async () => {
    const fake = fakeSsh("fail");
    await expect(sshTail("howard-32", "/x", { ssh: fake.ssh })).rejects.toThrow("ssh howard-32 failed (exit 255): ssh: Could not resolve hostname howard-32");
  });

  it("ends a run past its time (its whole process group), and one that sends too much", async () => {
    const slow = fakeSsh("sleep");
    const run = sshTail("h", "/x", { ssh: slow.ssh, timeoutMs: 300 });
    const child = await grandchild(slow);
    await expect(run).rejects.toThrow("did not answer");
    await child.gone();
    await expect(sshTail("h", "/x", { ssh: fakeSsh("flood").ssh })).rejects.toThrow("more than");
  });

  it("an abort ends a run under way (its whole process group): the service's dispose leaves no ssh", async () => {
    const slow = fakeSsh("sleep");
    const stop = new AbortController();
    const run = sshTail("h", "/x", { ssh: slow.ssh, signal: stop.signal });
    const child = await grandchild(slow);
    stop.abort();
    await expect(run).rejects.toThrow("stopped");
    await child.gone();
    await expect(sshTail("h", "/x", { ssh: slow.ssh, signal: stop.signal })).rejects.toThrow("stopped");

    const again = fakeSsh("sleep");
    const live = new LiveSources({ approval: () => ({ folder: "/", approved: true }), folder: () => "/", ssh: { program: again.ssh, env: async () => ({ PATH: process.env.PATH }) } });
    live.watch("p", "v1", "bot", ["ssh:h:/x"]);
    const read = await grandchild(again);
    live.dispose();
    await read.gone();
  });

  it("readSource asks `allowed` after the agent lookup, right before the spawn: false runs nothing", async () => {
    const fake = fakeSsh();
    writeFileSync(fake.out, "ok\n");
    let allowed = true;
    const env = async () => { allowed = false; return { PATH: process.env.PATH }; };
    await expect(readSource({ kind: "ssh", host: "h", path: "/x" }, "/", () => allowed, { program: fake.ssh, env })).rejects.toThrow("not allowed");
    expect(fake.argv()).toBeNull();
    expect(await readSource({ kind: "ssh", host: "h", path: "/x" }, "/", () => true, { program: fake.ssh, env: async () => ({ PATH: process.env.PATH }) })).toBe("ok\n");
    const dir = tempDir("live-src");
    mkdirSync(join(dir, "runs"));
    writeFileSync(join(dir, "runs", "a.log"), "50%\n");
    // A local file needs no host approval.
    expect(await readSource({ kind: "file", path: "runs/a.log" }, dir, () => false)).toBe("50%\n");
  });
});
