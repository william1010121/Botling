export class UsageError extends Error {}

export interface DiffLine { sign: "+" | "-"; line: number; text: string }
export interface DiffFile { path: string; status: "A" | "M" | "D" | "R"; lines: DiffLine[] }
export interface BoundaryHit { kind: string; why: string }
export interface CodeLine { path: string; line: number; text: string }
export interface MutationResult { baseline: string; statuses: Map<string, string>; counts: { killed: number; survived: number; invalid: number; notEvaluated: number } | null; commit: string | null }
export interface RemoteLog { sha: string | null; passed: boolean; ranTests: boolean; typecheckPassed: boolean }
export type CheckStatus = "ok" | "needed" | "fail" | "n/a" | "waived" | "advice";
export interface Check { id: "merged" | "tested" | "typecheck" | "mutation" | "awaits"; rule: string; status: CheckStatus; detail: string; items?: Array<BoundaryHit | CodeLine> }
export interface PremergeResult { base: { ref: string; sha: string }; head: { ref: string; sha: string }; files: number; checks: Check[] }
export interface PremergeOptions {
  root: string;
  base?: string;
  head?: string;
  tested?: string;
  typecheck?: string;
  mutationLogs?: string[];
  waive?: Partial<Record<"tested" | "typecheck" | "mutation", string>>;
}

export const BOUNDARY: ReadonlyArray<{ kind: string; path: RegExp; line: RegExp }>;
export function isExempt(path: string): boolean;
export function codeOf(text: string): string;
export function parseDiff(text: string): DiffFile[];
export function boundaryHits(file: DiffFile): BoundaryHit[];
export function signatureLines(file: DiffFile): CodeLine[];
export function authorityAwaits(file: DiffFile): CodeLine[];
export function parseMutationLog(text: string, name?: string): MutationResult;
export function judgeMutation(results: MutationResult[]): { ok: boolean; problems: string[]; mutants: number };
export function parseRemoteLog(text: string, name: string): RemoteLog;
export function premergeCheck(options: PremergeOptions): PremergeResult;
export function exitCode(result: PremergeResult, gate: boolean): 0 | 1;
export function format(result: PremergeResult): string;
export function parseArgs(argv: string[]): PremergeOptions & { gate: boolean; json: boolean; base: string; head: string; mutationLogs: string[]; waive: Record<string, string> };
