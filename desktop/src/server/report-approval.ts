import { PluginRow } from "../protocol/table-rows";
import { readRowBody } from "./replica";
import { pluginApproved } from "./slots/grant-check";
import type { Db } from "./store";

export function approvedReportRevision(db: Db, stream: string): string | null {
  const row = PluginRow.safeParse(readRowBody(db, stream, "plugin:botling.report"));
  return row.success && row.data.author !== "builtin" && pluginApproved(row.data) ? row.data.codeHash : null;
}
