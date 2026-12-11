// @vitest-environment jsdom
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { chromeIconPaths } from "../../src/contract/chrome-icon-paths";
import { reportDocument, reportFrame } from "../../builtin-plugins/botling.tickets/src/report-frame";
import { desktop } from "../helpers";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren(); });

it("renders offline charts in a scriptless sandbox and strips active or external content", () => {
  const input = `<title>Report</title><style>h1{color:teal}</style>
    <script>window.parent.postMessage("leak","*")</script><base href="https://example.invalid/">
    <meta http-equiv="refresh" content="0; https://example.invalid/">
    <link rel="stylesheet" href="https://example.invalid/style.css"><h1 onclick="run()">Question</h1>
    <svg id="plot"><path d="M0 0L5 5"/></svg><img src="data:image/png;base64,AA==" srcset="https://example.invalid/i">
    <a id="outside" href="https://example.invalid/" target="_top">Outside</a>
    <a id="local" href="#plot">Chart</a><iframe src="https://example.invalid/"></iframe>`;
  const frame = reportFrame(input);
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.srcdoc).toBe(reportDocument(input));
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")?.split("; ");
  expect(csp).toEqual(expect.arrayContaining(["default-src 'none'", "frame-src 'none'", "form-action 'none'", "img-src data:"]));
  expect(doc.querySelector("script, base, link, iframe, [onclick], [srcset], [target]")).toBeNull();
  expect(doc.querySelector('[http-equiv="refresh"], #outside[href]')).toBeNull();
  expect(doc.querySelector("#local")?.getAttribute("href")).toBe("#plot");
  expect(doc.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  expect(doc.querySelector("#plot path")?.getAttribute("d")).toBe("M0 0L5 5");
});

it("keeps the report mounted through progress and topic edits and draws the app icons", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const bundle = join(desktop, "out", "builtin-plugins", "botling.tickets", "dist", "web.js");
  const { activate } = await import(/* @vite-ignore */ bundle);
  const root = document.createElement("div");
  document.body.append(root);
  let rows = [{
    id: "T-01", text: "Question", type: "不懂的問題", topic: "待歸類", state: "規劃中", steps: [] as object[],
    assigned: { worker: "Worker", taskId: "w-5" }, parentId: null, reportPath: ".bot/tickets/T-01/report.html", delivery: "sent",
  }];
  let capacity = { limit: 4, running: 4, queuedTaskIds: ["w-5"] };
  let html = "<h1>First report</h1>";
  const host = vi.fn(async (method: string, params: { topic?: string }) => {
    if (method === "workerCapacity") return capacity;
    if (method === "report") return html;
    if (method === "setTopic") {
      rows = [{ ...rows[0]!, topic: params.topic! }];
      return rows[0];
    }
    return rows;
  });
  let dispose = () => {};
  activate({
    context: { botId: "project" }, host: { call: host },
    panels: { register: (_id: string, mount: (root: HTMLElement) => () => void) => { dispose = mount(root); } },
  });
  const button = (label: string) => root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(button("送出工單").querySelector("path")?.getAttribute("d")).toBe(chromeIconPaths.arrowUp);
    expect(root.querySelector(".worker-capacity")?.textContent).toBe("4/41");
    expect([...root.querySelectorAll(".worker-capacity path")].map(path => path.getAttribute("d")))
      .toEqual([chromeIconPaths.workers, chromeIconPaths.queue]);
    expect(root.querySelector(".worker-capacity")?.getAttribute("aria-label")).toBe("Worker 執行中 4，上限 4，排隊中 1");
    expect(root.querySelector(".ticket-row")?.textContent).toContain("排隊中");
    root.querySelector<HTMLButtonElement>(".ticket-row")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector(".pinned .state")?.textContent).toContain("排隊中");
    const frame = root.querySelector("iframe")!;
    expect(frame.srcdoc).toContain("First report");
    const removed: Node[] = [];
    const watch = new MutationObserver(records => { for (const record of records) removed.push(...record.removedNodes); });
    watch.observe(root, { childList: true, subtree: true });
    try {
      capacity = { ...capacity, queuedTaskIds: [] };
      rows = [{ ...rows[0]!, steps: [{ step: "1/3", note: "Worker progress" }] }];
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.textContent).toContain("Worker progress");
      expect(root.querySelector(".worker-capacity")?.textContent).toBe("4/40");
      expect(root.querySelector(".pinned .state")?.textContent).not.toContain("排隊中");
      expect(root.querySelector("iframe")).toBe(frame);
      expect(removed.some(node => node === frame || node.contains(frame))).toBe(false);

      expect(button("返回工單列表").querySelector("path")?.getAttribute("d")).toBe(chromeIconPaths.chevronLeft);
      button("變更主題").click();
      const input = root.querySelector<HTMLInputElement>('[aria-label="工單主題"]')!;
      input.value = "資料";
      input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(host).toHaveBeenCalledWith("setTopic", { botId: "project", id: "T-01", topic: "資料" });
      expect(root.querySelector(".pinned")?.textContent).toContain("資料");
      expect(root.querySelector("iframe")).toBe(frame);
      expect(removed.some(node => node === frame || node.contains(frame))).toBe(false);

      html = "<h1>Updated report</h1>";
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.querySelector("iframe")).not.toBe(frame);
      expect(root.querySelector("iframe")?.srcdoc).toContain("Updated report");
    } finally { watch.disconnect(); }
  } finally { dispose(); }
});
