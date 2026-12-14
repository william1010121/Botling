import type { Rule } from "../check.mjs";

export interface DocFinding { key: string; file: string; line: number; message: string }
export const DOCS: { standards: string; summary: string; lessons: string; evidence: string };
export const SUMMARY_MAX_BYTES: number;
export function checkStandardsDocs(texts: { standards: string; summary: string; lessons: string; evidence: string }): DocFinding[];
declare const rule: Rule;
export default rule;
