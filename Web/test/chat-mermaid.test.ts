/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { messageElement } from "../src/messages";
import type { MessageView } from "../src/types";

it("draws the stored EEG Mermaid fence in a normal bot reply", async () => {
  const fence = readFileSync(join(__dirname, "fixtures", "eeg-flowchart.md"), "utf8").trimEnd();
  const reply: MessageView = {
    id: "stored-eeg-reply", role: "bot", text: fence, streaming: false, stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, attachments: null, replyTo: null,
    replyPreview: null, openable: false,
  };
  const row = messageElement(reply, {});
  document.body.append(row);
  try {
    const card = row.querySelector<HTMLElement>(".md-mermaid-card");
    expect(card).not.toBeNull();
    await vi.waitFor(() => expect(card?.dataset.mermaidState).toBe("rendered"), { timeout: 2000 });
    expect(card?.querySelector("pre[hidden]")?.textContent).toBe(fence.split("\n").slice(1, -1).join("\n"));
    const svg = card?.querySelector(".md-mermaid-preview:not([hidden]) svg");
    expect(svg).not.toBeNull();
    expect(svg?.matches(".sketch")).toBe(true);
    expect(svg?.querySelectorAll(".sk-region-lane")).toHaveLength(4);
    expect(svg?.querySelectorAll(".sk-second")).toHaveLength(16);
    expect(svg?.textContent).toContain("①");
    expect(svg?.textContent).toContain("⑥");
    expect(svg?.querySelector('[data-mermaid-node="G1"] .ns')?.textContent).toContain("36 SPD blocks");
    const groups = [...svg!.querySelectorAll("[data-mermaid-group]")];
    expect(groups.map(group => group.getAttribute("data-mermaid-group"))).toEqual(["NN", "GEOM", "KNOWN", "ANON"]);
    expect(groups.map(group => group.querySelectorAll("[data-mermaid-node]").length)).toEqual([4, 2, 5, 3]);
    expect(svg?.querySelectorAll('[data-mermaid-group="NN"] .sk-region-label tspan').length).toBeGreaterThan(1);
    const labels = [...svg!.querySelectorAll("text")].map(label => label.textContent);
    expect(labels).toEqual(expect.arrayContaining([
      "神經支線: 15 -> 5 -> 1 階層蒸餾 (窗 0:562, ra_s01 白化)",
      "原始 Part 3 MAT 資料訓練 13 檔: S01-S09_T + S01-S04_E (3,744 trials)測試 5 檔: S05, S06, S0A, S0B, S0C_E (1,440 trials)",
      "逐列 argmax 依 sample_submission.csv 順序輸出submission_r7_retrain_t4.csv (1,440 筆, Kaggle 0.84763)",
    ]));
    const edges = Array.from(svg!.querySelectorAll("[data-mermaid-edge]"), edge => edge.getAttribute("data-mermaid-edge"));
    expect(edges.sort()).toEqual([
      "B1 B2", "B2 B3", "B3 B4", "A NN", "A GEOM", "K1 K3", "K2 K3", "K3 K4", "K4 K5",
      "U1 U2", "U2 U3", "B4 K1", "B4 K2", "B4 U1", "G1 K5", "G2 K5", "G1 U3", "G2 U3",
      "K5 OUT", "U3 OUT",
    ].sort());
  } finally {
    row.remove();
  }
});
