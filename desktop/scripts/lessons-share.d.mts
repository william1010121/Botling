export interface EvidenceLine { lesson: string; date: string; category: string }
export interface LiveRule { id: string; lesson: string; folded: string[]; split: string; reevaluate: string | null; gate: boolean }
export interface Share { ratio: number; low: number; high: number }
export type Verdict = "too early" | "inconclusive" | "no effect" | "effect";
export interface Evaluation extends LiveRule, Partial<Share> { counted: "bad-merge" | "all"; before: string; after: string; verdict: Verdict; due: boolean }
export function evidenceLines(archive: string): EvidenceLine[];
export function liveRules(standards: string, lessons: string): LiveRule[];
export function shareRatio(a: number, A: number, b: number, B: number): Share | null;
export function evaluate(rule: LiveRule, lines: EvidenceLine[], date: string): Evaluation;
export function lessonsShare(root: string, date: string): Evaluation[];
