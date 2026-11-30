import { Clock as EffectClock, Context, Effect, Layer, Logger as EffectLogger } from "effect";
import { workspaceRead } from "../app-tools/read";
import { logCore } from "../core-log";
import { writeFileAtomic } from "../durable/atomic";
import { TaggedError } from "./errors";

export class Clock extends Context.Tag("botling/core/Clock")<Clock, {
  readonly currentTimeMillis: Effect.Effect<number>;
}>() {}

export const ClockLive = Layer.succeed(Clock, { currentTimeMillis: EffectClock.currentTimeMillis });

export class Config extends Context.Tag("botling/core/Config")<Config, {
  readonly getEnv: (key: string) => Effect.Effect<string | undefined>;
}>() {}

export function configLayer(env: NodeJS.ProcessEnv = process.env) {
  return Layer.succeed(Config, {
    getEnv: (key) => Effect.sync(() => Object.hasOwn(env, key) ? env[key] : undefined),
  });
}

export class Logger extends Context.Tag("botling/core/Logger")<Logger, {
  readonly log: (line: string) => Effect.Effect<void>;
}>() {}

function singleLine(line: string): string {
  return line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function loggerLayer(writeLine: (line: string) => void = logCore) {
  const write = (line: string) => writeLine(singleLine(line));
  return Layer.merge(
    Layer.succeed(Logger, { log: (line) => Effect.sync(() => write(line)) }),
    EffectLogger.replace(EffectLogger.defaultLogger, EffectLogger.map(EffectLogger.stringLogger, write)),
  );
}

export class FileSystemError extends TaggedError("FileSystemError")<{ readonly message: string }> {}

type WorkspaceReader = ReturnType<typeof workspaceRead>;
type EffectWorkspaceReader = (args: Parameters<WorkspaceReader>[0]) => Effect.Effect<ReturnType<WorkspaceReader>>;

export class FileSystem extends Context.Tag("botling/core/FileSystem")<FileSystem, {
  /** Acquire once per trusted workspace/session root to retain the original directory identity. */
  readonly workspaceReader: (root: string) => Effect.Effect<EffectWorkspaceReader>;
  /** Atomic replacement for app-owned paths only. Workspace paths use the bounded reader. */
  readonly writeTrustedFileAtomic: (file: string, text: string) => Effect.Effect<void, FileSystemError>;
}>() {}

export const FileSystemLive = Layer.succeed(FileSystem, {
  workspaceReader: (root) => Effect.sync(() => {
    const read = workspaceRead(root);
    return (args) => Effect.sync(() => read(args));
  }),
  writeTrustedFileAtomic: (file, text) => Effect.try({
    try: () => writeFileAtomic(file, text),
    catch: () => new FileSystemError({ message: "Could not write the application file." }),
  }),
});
