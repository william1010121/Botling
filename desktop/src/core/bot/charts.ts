// BotCharts: Layer 2 on-demand Haiku in-place chart injection for a bot's replies.
// Follows the BotCards bridge convention: never mutates `record.text` or `record.displays`,
// deduplicates in-flight clicks per messageId, caches by sourceHash unless `force`, and
// re-checks record identity/generation after `await` (CS-02).
import { ContractError, type Event, type MessageView } from "../../contract";
import type { Bot } from "../bot";
import type { BotContext } from "./context";
import type { BotOptions } from "./types";
import type { ChatRecord, ChartOverlayStatus } from "../store/records";
import { DEFAULT_CHART_INJECTOR_MODEL } from "../settings";
import {
  claudeChartRunner,
  injectChartsForText,
  shouldSkipChartInjection,
  sourceHashOf,
  type ChartInjectorRunner,
} from "../chart-inject";

export interface InjectChartsResult {
  status: ChartOverlayStatus;
  count: number;
  error?: string;
}

function cleanError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "Chart generation failed.");
  const oneLine = raw.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return (oneLine || "Chart generation failed.").slice(0, 400);
}

export class BotCharts {
  constructor(private readonly host: Bot, private readonly ctx: BotContext) {}

  // ---- Bridge: borrowed from `Bot` ----
  private get options(): BotOptions { return this.ctx.options; }
  private get owner(): Bot { return this.ctx.owner; }
  private get id(): string { return this.ctx.id; }
  private get records(): ChatRecord[] { return this.owner.records; }
  private persist(soon = false) { this.owner.persist(soon); }
  private messageView(record: ChatRecord): MessageView { return this.owner.messageView(record); }
  private emit(event: Event) { this.ctx.emit(event); }

  private readonly inFlight = new Set<string>();
  private readonly generation = new Map<string, number>();

  private resolveModel(): string {
    return this.options.chartInjectorModel?.() || DEFAULT_CHART_INJECTOR_MODEL;
  }

  private resolveRunner(): ChartInjectorRunner | null {
    if (this.options.chartInjector) return this.options.chartInjector;
    const cli = this.options.engineCli?.("claude") ?? null;
    return cli ? claudeChartRunner(cli) : null;
  }

  async injectCharts(
    messageId: string,
    opts: { clear?: boolean; force?: boolean } = {},
  ): Promise<InjectChartsResult> {
    const record = this.records.find((candidate) => candidate.id === messageId);
    if (!record) throw new ContractError("not_found", "No such message.");
    if (record.role !== "bot") throw new ContractError("bad_request", "Charts can only be injected on bot replies.");

    if (opts.clear) {
      // Bump generation so any in-flight call resolves as stale and never revives a cleared overlay (CS-02).
      this.generation.set(messageId, (this.generation.get(messageId) ?? 0) + 1);
      delete record.chartOverlay;
      this.persist();
      this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });
      return { status: "empty", count: 0 };
    }

    const sourceHash = sourceHashOf(record.text);

    // In-flight dedup: double-clicks never spawn duplicate CLI processes.
    if (this.inFlight.has(messageId)) {
      const existing = record.chartOverlay;
      return {
        status: existing?.status ?? "loading",
        count: existing?.charts.length ?? 0,
        ...(existing?.error ? { error: existing.error } : {}),
      };
    }

    // Cache hit when already ready for the exact same text and not forced.
    if (!opts.force && record.chartOverlay?.status === "ready" && record.chartOverlay.sourceHash === sourceHash) {
      return { status: "ready", count: record.chartOverlay.charts.length };
    }

    const model = this.resolveModel();

    // Short-circuit when message has no chartable numeric content (0 LLM calls).
    if (shouldSkipChartInjection(record.text)) {
      record.chartOverlay = { status: "empty", model, updatedAt: Date.now(), sourceHash, charts: [] };
      this.persist();
      this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });
      return { status: "empty", count: 0 };
    }

    const runner = this.resolveRunner();
    if (!runner) {
      const error = "Claude CLI is not available.";
      record.chartOverlay = { status: "failed", model, updatedAt: Date.now(), sourceHash, error, charts: [] };
      this.persist();
      this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });
      return { status: "failed", count: 0, error };
    }

    const gen = (this.generation.get(messageId) ?? 0) + 1;
    this.generation.set(messageId, gen);
    this.inFlight.add(messageId);

    // Immediately show loading state; do not persist transient loading so crashes never stick.
    record.chartOverlay = { status: "loading", model, updatedAt: Date.now(), sourceHash, charts: [] };
    this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });

    const textSnapshot = record.text;
    const template = this.options.components?.library.template("inline-chart") ?? null;

    try {
      const { charts } = await injectChartsForText({ text: textSnapshot, model, runner, template });

      // CS-02: re-check after await — clear/removal/text-change during flight invalidates this result.
      if (this.generation.get(messageId) !== gen) {
        return { status: "empty", count: 0 };
      }
      const current = this.records.find((candidate) => candidate.id === messageId);
      if (!current || sourceHashOf(current.text) !== sourceHash) {
        return { status: "empty", count: 0 };
      }

      const status: ChartOverlayStatus = charts.length > 0 ? "ready" : "empty";
      current.chartOverlay = { status, model, updatedAt: Date.now(), sourceHash, charts };
      this.persist();
      this.emit({ type: "message.updated", botId: this.id, message: this.messageView(current) });
      return { status, count: charts.length };
    } catch (err) {
      const error = cleanError(err);
      if (this.generation.get(messageId) !== gen) {
        return { status: "empty", count: 0 };
      }
      const current = this.records.find((candidate) => candidate.id === messageId);
      if (!current || sourceHashOf(current.text) !== sourceHash) {
        return { status: "failed", count: 0, error };
      }
      current.chartOverlay = { status: "failed", model, updatedAt: Date.now(), sourceHash, error, charts: [] };
      this.persist();
      this.emit({ type: "message.updated", botId: this.id, message: this.messageView(current) });
      return { status: "failed", count: 0, error };
    } finally {
      this.inFlight.delete(messageId);
    }
  }
}
