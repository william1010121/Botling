import { join } from "node:path";
import { z } from "zod";
import { TabRow, type TabViewSource } from "../../contract/tabs";
import { stateFile } from "../state-file";

const TabsFile = z.strictObject({ version: z.literal(1), bots: z.record(z.string(), z.array(TabRow)) });

export class TabStore {
  private readonly file;
  constructor(dataDir: string) {
    this.file = stateFile<z.infer<typeof TabsFile>>({
      path: join(dataDir, "tabs.json"), schema: TabsFile,
      fallback: () => ({ version: 1 as const, bots: {} }), onCorrupt: "fallback",
    });
  }

  list(owner: string): TabRow[] {
    const { bots } = this.file.read();
    return Object.hasOwn(bots, owner) ? bots[owner]! : [];
  }

  find(owner: string, source: TabViewSource): TabRow | undefined {
    return this.list(owner).find(row => row.source.kind === "view" && row.source.plugin === source.plugin && row.source.view === source.view);
  }

  put(owner: string, row: TabRow): void {
    const file = this.file.read();
    const rows = Object.hasOwn(file.bots, owner) ? file.bots[owner]! : [];
    const index = rows.findIndex(other => other.id === row.id);
    if (index === -1) rows.push(TabRow.parse(row));
    else rows[index] = TabRow.parse(row);
    this.file.write({ version: 1, bots: { ...file.bots, [owner]: rows } });
  }

  findId(tabId: string): { owner: string; row: TabRow } | null {
    for (const [owner, rows] of Object.entries(this.file.read().bots)) {
      const row = rows.find(candidate => candidate.id === tabId);
      if (row) return { owner, row };
    }
    return null;
  }
}

export function boundBot(owner: string, rows: TabRow[], row: TabRow): string | null {
  const seen = new Set<string>();
  while (row.bot.mode === "shared") {
    if (seen.has(row.id)) return null;
    seen.add(row.id);
    const id = row.bot.tabId;
    const next = rows.find(candidate => candidate.id === id);
    if (!next) return null;
    row = next;
  }
  return row.bot.mode === "owner" ? owner : row.bot.botId;
}
