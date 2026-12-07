// @vitest-environment node
// The plugin RPC boundary, reading the host's stdout: one JSON message per line, a line over 4 MB is dropped and logged
// (the stream goes on with the next line), a malformed line is ignored, nothing is acted on after the connection ended.
// Each test below fails if the matching guard in PluginHostClient.read / splitterFor is removed or loosened (CS-03).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PluginHostClient, type HostHandlers } from "../../src/core/plugins/host-client";
import { deferred, flush } from "../kernel-driver";

const MAX_LINE = 4 * 1024 * 1024;
const scratch = mkdtempSync(join(tmpdir(), "host-lines-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fakeHost() {
  const heard: { method: string; params: unknown }[] = [];
  const logs: string[] = [];
  const loadId = deferred<number>();
  let handlers!: HostHandlers;
  const client = new PluginHostClient("unused", {
    command: "",
    launch: (_script, _cwd, _env, given) => {
      handlers = given;
      return {
        pid: 4242,
        write: (line) => {
          const request = JSON.parse(line);
          if (request.method === "load") loadId.resolve(request.id);
        },
        terminate: async () => {},
      };
    },
  }, join(scratch, "client"), (line) => logs.push(line));
  client.onNotification = (method, params) => { heard.push({ method, params }); };
  client.update([{ name: "x", version: "1", main: "", fingerprint: "f", settings: {}, storageDir: join(scratch, "x") }]);
  const send = (chunk: string) => handlers.data(chunk);
  const exit = () => handlers.exit(1, null);
  return { client, heard, logs, send, exit, loadId: loadId.promise };
}

/** A notification line of exactly `size` bytes (ASCII only). */
function noteOfSize(size: number, tag: string) {
  const bare = JSON.stringify({ method: "ping", params: { tag, pad: "" } });
  return JSON.stringify({ method: "ping", params: { tag, pad: "p".repeat(size - bare.length) } });
}
const note = (tag: string) => JSON.stringify({ method: "ping", params: { tag } });
const tags = (heard: { params: unknown }[]) => heard.map((entry) => (entry.params as { tag: string }).tag);

describe("the host client reading the plugin host's stdout", () => {
  it("a line over 4 MB that ends in a newline is dropped and logged; the lines around it are read", async () => {
    const { client, heard, logs, send } = fakeHost();
    send(note("before") + "\n" + noteOfSize(MAX_LINE + 1, "big") + "\n" + note("after") + "\n");
    expect(tags(heard)).toEqual(["before", "after"]);
    expect(logs.filter((line) => line.includes("longer than 4 MB"))).toHaveLength(1);
    client.stop();
    await flush();
  });

  it("rejects a pending call as soon as a split UTF-8 reply exceeds the byte limit", async () => {
    const { client, heard, send } = fakeHost();
    const reply = expect(client.request("web", {})).rejects.toThrow("larger than 4 MB");
    send('{"id":1,"result":"' + "界".repeat(1_000_000));
    send("界".repeat(400_000) + '"}\n' + note("after error") + "\n");
    await reply;
    expect(tags(heard)).toEqual(["after error"]);
    client.stop();
    await flush();
  });

  it("keeps a pending load alive when a large notification precedes its response", async () => {
    const { client, send, loadId } = fakeHost();
    try {
      send('{"method":"ready"}\n');
      const id = await loadId;
      const web = expect(client.request("web", {})).rejects.toThrow("larger than 4 MB");
      const command = expect(client.request("command", {})).rejects.toThrow("larger than 4 MB");
      send(noteOfSize(MAX_LINE + 1, "big") + "\n" + JSON.stringify({ id, result: { failed: [] } }) + "\n");
      await Promise.all([web, command]);
      await flush();
      expect(client.runs("x")).toBe(true);
    } finally { await client.shutdown(); }
  });

  it("a line of exactly 4 MB is read (the cap is inclusive)", async () => {
    const { client, heard, logs, send } = fakeHost();
    send(noteOfSize(MAX_LINE, "exact") + "\n");
    expect(tags(heard)).toEqual(["exact"]);
    expect(logs.filter((line) => line.includes("longer than 4 MB"))).toEqual([]);
    client.stop();
    await flush();
  });

  it("a line that never ends is dropped once, its tail is not read as a message, and the next line is", async () => {
    const { client, heard, logs, send } = fakeHost();
    const big = noteOfSize(MAX_LINE + 1024, "never");
    // The first piece passes the cap before any newline; the next one ends the dropped line and looks like a whole message.
    send(big.slice(0, MAX_LINE + 10));
    send(note("tail") + "\n");
    send(note("next") + "\n");
    expect(tags(heard)).toEqual(["next"]);
    expect(logs.filter((line) => line.includes("longer than 4 MB"))).toHaveLength(1);
    client.stop();
    await flush();
  });

  it("a malformed or non-message line is ignored, not thrown on, and the stream goes on", async () => {
    const { client, heard, logs, send } = fakeHost();
    send("not json\n{\"method\":\n[1,2]\n" + JSON.stringify({ method: "ping", id: -1 }) + "\n" + note("good") + "\n");
    expect(tags(heard)).toEqual(["good"]);
    // Valid JSON of the wrong shape is logged; plain garbage is not.
    expect(logs.filter((line) => line.includes("malformed message"))).toHaveLength(2);
    client.stop();
    await flush();
  });

  it("CRLF and blank lines are accepted, and a message split across chunks is joined", async () => {
    const { client, heard, send } = fakeHost();
    const text = note("one") + "\r\n\r\n   \n" + note("two") + "\n";
    for (let at = 0; at < text.length; at += 7) send(text.slice(at, at + 7));
    expect(tags(heard)).toEqual(["one", "two"]);
    client.stop();
    await flush();
  });

  it("a multi-byte character in a message arrives whole", async () => {
    const { client, heard, send } = fakeHost();
    send(note("你好🙂") + "\n");
    expect(tags(heard)).toEqual(["你好🙂"]);
    client.stop();
    await flush();
  });

  it("lines after the one that made the host exit, in the same chunk, are not acted on", async () => {
    const { client, heard, send, exit } = fakeHost();
    client.onNotification = (method, params) => { heard.push({ method, params }); if (tags(heard).at(-1) === "first") exit(); };
    send(note("first") + "\n" + note("second") + "\n");
    expect(tags(heard)).toEqual(["first"]);
    await client.shutdown();
  });

  it("nothing is read after the host exited", async () => {
    const { client, heard, send, exit } = fakeHost();
    send(note("live") + "\n");
    exit();
    await client.shutdown();
    send(note("late") + "\n");
    expect(tags(heard)).toEqual(["live"]);
  });
});
