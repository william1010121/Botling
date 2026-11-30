// The shell storage quota and namespace check. The renderer's storage service (`renderer/shell/storage.ts`, which re-exports these
// names) and the main process's per-window file store (`main/shell-storage.ts`) both enforce them, so main never imports renderer
// code. Pure: no I/O, no DOM.
export const SHELL_STORAGE_QUOTA_BYTES = 1024 * 1024;

const NAMESPACE_RE = /^(?:[a-z0-9][a-z0-9._-]{0,213}|:[a-z0-9][a-z0-9._-]{0,62})$/;

export class ShellStorageError extends Error {
  constructor(
    readonly code: "validation" | "quota" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "ShellStorageError";
  }
}

export function cleanLogText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
}

/** Validates a plugin namespace before any lookup or persistence (no `.`, `..`, slashes, or control chars). */
export function validateShellStorageNamespace(namespace: unknown): string {
  if (typeof namespace !== "string" || !NAMESPACE_RE.test(namespace) || namespace.includes("..")) {
    throw new ShellStorageError("validation", `Validation: invalid shell storage namespace ${JSON.stringify(typeof namespace === "string" ? cleanLogText(namespace) : String(namespace))}.`);
  }
  return namespace;
}
