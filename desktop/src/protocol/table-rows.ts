// Botling 3 wire protocol v1: the rows of this server's `srv:<serverId>` table stream (`plugin:` and `audit:` rows)
// and the `rows` message that carries them to the local front end.
import { z } from "zod";
import { CommandTypeEnum } from "../contract";
import { canonicalJson } from "./entries";
import { EntryHash, Id, LogId, Seq, ServerId, ServerState } from "./ids";

/** The most an `audit:` or `plugin:` row's canonical JSON may be. */
export const TABLE_ROW_CHARS = 32 * 1024;
/** At most this many rows in one `rows` frame (§20). */
export const ROWS_LIMIT = 500;
/** Tombstones are kept this long, then purged (§8.2). */
export const TOMBSTONE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const fitsIn = (limit: number) => (value: unknown) => {
  try { return canonicalJson(value).length <= limit; } catch { return false; }
};

/** A table stream: `srv:<serverId>`. */
export const TableStreamId = z.string().max(80).regex(/^srv:[A-Za-z0-9_.:-]{1,64}$/);

/** A row key: `plugin:<name>`, `audit:<id>`, or another `<kind>` / `<kind>:<id>` key. */
export const RowKey = z.string().max(100).regex(/^[a-z][a-z0-9_-]{0,31}(:[A-Za-z0-9_.:-]{1,64})?$/);
export type RowKey = z.infer<typeof RowKey>;

/** `audit:<id>` — plugin grant/write/carry audit rows (§8.2). */
export const AuditRow = z.strictObject({
  act: z.string().min(1).max(40).regex(/^[a-z]+([.-][a-z]+)*$/),
  at: z.number().int().nonnegative(),
  statement: EntryHash.optional(),
  by: Id.optional(),
  member: Id.optional(),
  name: z.string().max(200).optional(),
  reason: z.string().max(500).optional(),
  size: z.number().int().nonnegative().optional(),
  hash: z.string().max(80).optional(),
}).refine(fitsIn(TABLE_ROW_CHARS), { message: "an audit row is too large" });
export type AuditRow = z.infer<typeof AuditRow>;

/** A plugin grant tier (D52, §8.2). */
export const Tier = z.enum(["read", "request", "write"]);
export type Tier = z.infer<typeof Tier>;

/** Same format as `Via.codeHash` (protocol/messages.ts). */
const PluginCodeHash = z.string().min(1).max(100).regex(/^[A-Za-z0-9:_.-]+$/);
const PluginManifestItem = z.string().max(200);
const PluginManifestList = z.array(PluginManifestItem).max(100);
const PluginCommandType = CommandTypeEnum;

/** One per-codeHash grant recorded in a `plugin:<name>` row (D52, §8.2). */
export const PluginGrant = z.strictObject({
  tier: Tier,
  reads: z.array(PluginManifestItem).max(50),
  requests: z.array(PluginCommandType).max(100),
  grantedBy: z.enum(["user", "import", "builtin"]),
  at: z.number().int().nonnegative(),
});
export type PluginGrant = z.infer<typeof PluginGrant>;

const PluginManifest = z.strictObject({
  tier: Tier,
  reads: PluginManifestList,
  requests: z.array(PluginCommandType).max(100),
  owns: PluginManifestList,
  provides: PluginManifestList,
  requires: PluginManifestList,
  uses: PluginManifestList,
  clients: PluginManifestList,
  needsShell: PluginManifestList,
});

/**
 * `plugin:<name>` — an installed plugin and its per-codeHash grants (D52, §8.2). `files` carries
 * `{web: "sha256:<hex>"}` (M7-09a): the hash of the built web part kept under `plugin-bundles/<hex>`.
 */
export const PluginRow = z.strictObject({
  codeHash: PluginCodeHash,
  manifest: PluginManifest,
  author: z.enum(["builtin", "user", "bot", "import"]),
  files: z.unknown().optional(),
  grants: z.record(PluginCodeHash, PluginGrant).refine((grants) => Object.keys(grants).length <= 20, { message: "at most 20 grants" }),
}).refine(fitsIn(TABLE_ROW_CHARS), { message: "a plugin row is too large" });
export type PluginRow = z.infer<typeof PluginRow>;

/**
 * `server:<id>` — one satellite of this primary as `welcome.servers` lists it (design P, card R15): written when its
 * state, name or `since` changes after a window attached, so the change reaches it without a new `welcome`. Every field
 * is always there (a row is the whole entry, never a partial update, CS-19). Display data only: nothing reads authority
 * from it. The name is one clean line (no control characters).
 */
export const ServerRow = z.strictObject({
  id: ServerId,
  name: z.string().min(1).max(200).refine((name) => !/[\p{Cc}\u2028\u2029]/u.test(name), { message: "a server name is one line" }),
  state: ServerState,
  since: z.number().int().nonnegative().nullable(),
  /**
   * Only on a `gone` satellite whose link stopped for good: why (the remedy differs: `diverged` is a retry, `token` a new
   * setup). Not in `welcome.servers` (its entries are strict); a window reads it from the row.
   */
  stopped: z.enum(["not-satellite", "token", "incompatible", "diverged", "store"]).optional(),
});
export type ServerRow = z.infer<typeof ServerRow>;

/** The body schema a row key takes; null for a kind this version does not know (kept as it is, N4). */
export function rowBodySchema(key: string): z.ZodType | null {
  if (key.startsWith("audit:")) return AuditRow;
  if (key.startsWith("plugin:")) return PluginRow;
  if (key.startsWith("server:")) return ServerRow;
  return null;
}

/** Whether this version knows the row's kind (and so checks its body); a reader ignores the others (N4). */
export function knownRowKey(key: string): boolean {
  return rowBodySchema(key) !== null;
}

/** The body of a row of an unknown kind: any JSON value up to the size of a table row, kept and passed on verbatim. */
export const UnknownRowBody = z.unknown().refine((body) => body !== undefined && fitsIn(TABLE_ROW_CHARS)(body), { message: "a row of an unknown kind is at most a table row of JSON" });

/** One row of a table stream: a body checked against its key, or a tombstone. */
export const TableRow = z.strictObject({
  key: RowKey,
  rev: Seq.min(1),
  body: z.unknown().optional(),
  deleted: z.literal(true).optional(),
}).superRefine((row, ctx) => {
  if (row.deleted) {
    if (row.body !== undefined) ctx.addIssue({ code: "custom", path: ["body"], message: "a tombstone has no body" });
    return;
  }
  if (row.body === undefined) { ctx.addIssue({ code: "custom", path: ["body"], message: "a row has a body or is deleted" }); return; }
  const schema = rowBodySchema(row.key) ?? UnknownRowBody;
  const parsed = schema.safeParse(row.body);
  if (!parsed.success) for (const issue of parsed.error.issues.slice(0, 5)) ctx.addIssue({ code: "custom", path: ["body", ...issue.path.map(String)], message: issue.message });
});
export type TableRow = z.infer<typeof TableRow>;

/** Rows of a table stream with `after < rev ≤ to`, sorted by `rev` (each key once): one atomic catch-up batch (§8.2). */
export const Rows = z.strictObject({
  t: z.literal("rows"),
  stream: TableStreamId,
  logId: LogId,
  after: Seq,
  to: Seq,
  rows: z.array(TableRow).max(ROWS_LIMIT),
  more: z.boolean(),
}).superRefine((batch, ctx) => {
  if (batch.after > batch.to) ctx.addIssue({ code: "custom", path: ["after"], message: "after must not be above to" });
  const keys = new Set<string>();
  let last = batch.after;
  batch.rows.forEach((row, index) => {
    if (row.rev <= last) ctx.addIssue({ code: "custom", path: ["rows", index, "rev"], message: "revs rise and are above after" });
    if (row.rev > batch.to) ctx.addIssue({ code: "custom", path: ["rows", index, "rev"], message: "a rev above to" });
    if (keys.has(row.key)) ctx.addIssue({ code: "custom", path: ["rows", index, "key"], message: "a key is in a batch once" });
    keys.add(row.key);
    last = row.rev;
  });
});
export type Rows = z.infer<typeof Rows>;

/** The server a table stream belongs to. */
export function tableOwner(stream: string): string | null {
  const parsed = TableStreamId.safeParse(stream);
  if (!parsed.success) return null;
  const owner = stream.slice(4);
  return ServerId.safeParse(owner).success ? owner : null;
}
