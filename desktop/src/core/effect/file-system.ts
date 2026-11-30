import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { workspaceRead } from "../app-tools/read";
import { writeFileAtomic } from "../durable/atomic";

export class FileSystemError extends Schema.TaggedError<FileSystemError>()("FileSystemError", {
  cause: Schema.Defect(),
}) {
  override get message(): string { return "Could not write the application file."; }
}

type WorkspaceReader = ReturnType<typeof workspaceRead>;
type EffectWorkspaceReader = (args: Parameters<WorkspaceReader>[0]) => Effect.Effect<ReturnType<WorkspaceReader>>;

export class FileSystem extends Context.Service<FileSystem, {
  /** Acquire once per trusted workspace/session root to retain the original directory identity. */
  readonly workspaceReader: (root: string) => Effect.Effect<EffectWorkspaceReader>;
  /** Atomic replacement for app-owned paths only. Workspace paths use the bounded reader. */
  readonly writeTrustedFileAtomic: (file: string, text: string) => Effect.Effect<void, FileSystemError>;
}>()("botling/core/FileSystem") {}

const make = Effect.sync(() => FileSystem.of({
  workspaceReader: Effect.fn("FileSystem.workspaceReader")(function* (root: string) {
    const read = yield* Effect.sync(() => workspaceRead(root));
    return Effect.fn("FileSystem.workspaceRead")(function* (args: Parameters<WorkspaceReader>[0]) {
      return yield* Effect.sync(() => read(args));
    });
  }),
  writeTrustedFileAtomic: Effect.fn("FileSystem.writeTrustedFileAtomic")(function* (file: string, text: string) {
    yield* Effect.try({
      try: () => writeFileAtomic(file, text),
      catch: (cause) => new FileSystemError({ cause }),
    });
  }),
}));

export const layer = Layer.effect(FileSystem, make);
