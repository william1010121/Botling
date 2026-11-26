import { PluginRow } from "../protocol/table-rows";
import { readRowBody } from "./replica";
import { pluginApproved } from "./slots/grant-check";
import type { Db } from "./store";

export function approvedReportRevision(db: Db, stream: string): string | null {
  return approvedReleaseRevision(db, stream, "botling.report");
}

export function approvedReleaseRevision(db: Db, stream: string, name: "botling.report" | "botling.whiteboard"): string | null {
  const row = PluginRow.safeParse(readRowBody(db, stream, `plugin:${name}`));
  return row.success && row.data.author !== "builtin" && pluginApproved(row.data) ? row.data.codeHash : null;
}
