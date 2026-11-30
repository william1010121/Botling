import type { ComponentInfo } from "./types";

declare const __HISTORICAL_INLINE_TEMPLATES__: Record<string, string> | undefined;

export function isHistoricalInline(name: string): boolean {
  return name === "inline-chart" || name === "inline-report-block";
}

export function historicalInlineComponent(name: string): ComponentInfo | undefined {
  const templates = typeof __HISTORICAL_INLINE_TEMPLATES__ === "undefined" ? undefined : __HISTORICAL_INLINE_TEMPLATES__;
  if (!templates || !isHistoricalInline(name) || !Object.hasOwn(templates, name)) return undefined;
  return { template: templates[name]!, version: 0, updated: false, working: false, hasPrevious: false };
}
