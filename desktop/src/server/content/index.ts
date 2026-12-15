// The content path's local part of `botlingd` (protocol v1 §9A.2–§9A.4, §9A.7): the files a finished line names are
// referenced in the entry's transaction by their source (no copy is kept: user decision 2026-12-15), and served to
// Electron main as they are now through `content.find` / `content.open` on the local socket.
export { contentTypeOf, FILES_PER_LINE_LIMIT, isProtectedPath, namedFiles, pathOfFileRef, type ContentKind, type LineLike, type NamedFile } from "./files";
export { convertRows, isSourceRow, lineMediaDir, PIN_NAME, pinsDir, removeCopies, rowsNamingPins, sourceOf, type Converted, type Freed, type NoPinsHost } from "./no-pins";
export { sourceContentId, statSig, type StatSig } from "./source";
export { contentLineHook } from "./tap";
export {
  ContentService, finishedLine,
  type ContentAnswer, type ContentRequest, type ContentServiceOptions, type ContentStore, type NotedFile, type NotedLine, type Recovered, type SourceNow,
} from "./service";
