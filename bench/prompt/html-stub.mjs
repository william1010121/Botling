#!/usr/bin/env node
// A stand-in for Botling's html_preview and html_render (run.mjs --html-tools), over MCP stdio (one JSON-RPC message a line).
// The bench has no app: this lets a prompt's "when html_render is available" hold, so a model can attach a card instead of
// writing a table. It serves the tool list it is given (the variant's own descriptions, dump-prompt.mjs `framing().htmlTools`)
// and answers every call with a fixed, plausible result: a preview with no picture, a render id. Nothing is drawn or written.
//
//   node bench/prompt/html-stub.mjs <tools.json>
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/** The answer to one JSON-RPC request (null for a notification). Pure: the same request gives the same answer. */
export function answer(tools, message) {
  const { id, method, params } = message ?? {};
  if (id === undefined || id === null) return null;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const text = (value) => ok({ content: [{ type: "text", text: JSON.stringify(value) }] });
  if (method === "initialize") {
    return ok({ protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "botling-bench", version: "1" } });
  }
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools });
  if (method === "tools/call" && params?.name === "html_preview") {
    return text({ preview: "pv-000000000001", width: 728, contentHeight: 360, screenshotHeight: 360, states: [], console: [], pageErrors: [], blockedRequests: 0 });
  }
  if (method === "tools/call" && params?.name === "html_render") {
    const ref = createHash("sha256").update(String(params.arguments?.requestId ?? "")).digest("hex").slice(0, 32);
    return text({ id: ref, height: params.arguments?.height ?? 360,
      message: `Shown where you write <render id="${ref}"/> in your reply; without a tag it is shown above your reply. Do not restate what the chart shows; write only what it doesn't.` });
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method === "tools/call" ? `tool ${params?.name}` : `method ${method}`}` } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tools = JSON.parse(readFileSync(process.argv[2], "utf8"));
  createInterface({ input: process.stdin }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const reply = answer(tools, message);
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
}
