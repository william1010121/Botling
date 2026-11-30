import { open, type FileHandle } from "node:fs/promises";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { BackgroundTask } from "./background-tasks";
import { fromPromise } from "./effect/from-promise";
import { fromSwiftDate } from "./store/records";
import type { SubagentRecord } from "./subagents";

class BackgroundOutputReadError extends Schema.TaggedError<BackgroundOutputReadError>()("BackgroundOutputReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string { return "Could not read the background task output."; }
}

export class BackgroundOutputCloseError extends Schema.TaggedError<BackgroundOutputCloseError>()("BackgroundOutputCloseError", {
  cause: Schema.Defect(),
}) {
  override get message(): string { return "Could not close the background task output."; }
}

export class BackgroundWork extends Context.Service<BackgroundWork, {
  readonly output: (task: BackgroundTask, subagent?: SubagentRecord) => Effect.Effect<string, BackgroundOutputCloseError>;
}>()("botling/core/BackgroundWork") {}

/** BackgroundTask.tail: read at most 16 KiB, discard a partial first line, keep eight nonblank lines. */
const readTail = (file: FileHandle) => fromPromise(async () => {
  const { size } = await file.stat();
  const from = Math.max(0, size - 16_384);
  const bytes = Buffer.alloc(Math.min(size, 16_384));
  const { bytesRead } = await file.read(bytes, 0, bytes.length, from);
  let text = bytes.subarray(0, bytesRead).toString("utf8");
  if (from > 0 && text.includes("\n")) text = text.slice(text.indexOf("\n") + 1);
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n")
    .map((line) => line.split("\r").filter(Boolean).at(-1)?.trim() ?? "").filter(Boolean)
    .map((line) => [...line].length > 300 ? [...line].slice(0, 300).join("") + "…" : line).slice(-8).join("\n");
}, (cause) => new BackgroundOutputReadError({ cause }));

const unreadable = { BackgroundOutputReadError: () => Effect.succeed(null) };
const tail = Effect.fn("BackgroundWork.tail")(function* (path: string) {
  return yield* Effect.acquireUseRelease(
    fromPromise(() => open(path, "r"), (cause) => new BackgroundOutputReadError({ cause })).pipe(Effect.catchTags(unreadable)),
    (file) => file ? readTail(file).pipe(Effect.catchTags(unreadable)) : Effect.succeed(null),
    (file) => file ? fromPromise(() => file.close(), (cause) => new BackgroundOutputCloseError({ cause })) : Effect.void,
  );
});

const make = Effect.sync(() => BackgroundWork.of({
  output: Effect.fn("BackgroundWork.output")(function* (task: BackgroundTask, subagent?: SubagentRecord) {
    if (task.kind === "command" && task.outputFile) {
      const text = yield* tail(task.outputFile);
      if (text) return text;
    }
    if (task.kind === "wakeup" || task.kind === "cron") {
      const when = typeof task.fireAt === "number" ? `Fires ${new Date(fromSwiftDate(task.fireAt)).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}` : null;
      const schedule = task.schedule ? `cron ${task.schedule}${task.recurring === false ? " (once)" : ""}` : null;
      return [[schedule, task.status === "running" ? when : task.summary].filter(Boolean).join(" · "), task.detail].filter(Boolean).join("\n\n");
    }
    if (task.summary != null && (task.status !== "running" || task.kind === "command" || task.kind === "monitor")) return task.summary;
    if (task.kind === "agent" && subagent) {
      if (subagent.status !== "running" && subagent.result) return subagent.result;
      const recent = subagent.steps.slice(-4).map((step) => {
        const line = step.title.split(/[\r\n\u2028\u2029]/)[0] ?? "";
        return step.kind === "text" ? `· ${line}` : step.kind === "message" ? `← ${step.detail ?? line}` : `› ${step.title}`;
      });
      if (recent.length) return recent.join("\n");
    }
    switch (task.status) {
      case "running": return task.kind === "agent" ? "Working; nothing to show yet." : task.kind === "monitor" ? "Watching; no event yet." : "No output yet.";
      case "stopped": return "The bot's process ended before this reported back.";
      case "interrupted": return "The app restarted while this ran; it was killed.";
      default: return "No output was kept.";
    }
  }),
}));

export const layer = Layer.effect(BackgroundWork, make);
