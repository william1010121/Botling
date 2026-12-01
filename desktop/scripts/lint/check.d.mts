export interface SourceFile { path: string; text: string }
export interface Finding { key: string; file: string; line: number; message: string }
export interface PendingFinding extends Finding { card: string }
export interface RuleResult { counts: Record<string, number>; violations: Finding[]; pending?: PendingFinding[]; advice?: Omit<Finding, "key">[]; hard?: Finding[] }
export interface Rule {
  id: string;
  description: string;
  granular?: boolean;
  advice?: boolean;
  run(files: SourceFile[], ctx: Context): RuleResult;
}
export interface Context { desktopPackage?: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }; extraTexts?: string[]; tsconfigTypes?: string[]; assets?: SourceFile[] }
export interface Baseline { version: number; rules: Record<string, Record<string, number>> }
export interface Regression { rule: string; key: string; was: number; now: number; granular: boolean; findings: Finding[] }
export interface Comparison { regressions: Regression[]; improved: { rule: string; key: string; was: number; now: number }[]; hard: (Finding & { rule: string })[] }
export const BASELINE_PATH: string;
export function loadRules(): Promise<Rule[]>;
export function loadContext(root?: string): Context;
export function runRules(rules: Rule[], files: SourceFile[], ctx: Context, withAdvice?: boolean): Record<string, RuleResult>;
export function compare(rules: Rule[], results: Record<string, RuleResult>, baseline: Baseline): Comparison;
export function updateBaseline(rules: Rule[], results: Record<string, RuleResult>, baseline: Baseline, allowIncrease?: string[]): { baseline: Baseline; refused: { rule: string; key: string; was: number; now: number }[] };
export function formatBaseline(baseline: Baseline): string;
