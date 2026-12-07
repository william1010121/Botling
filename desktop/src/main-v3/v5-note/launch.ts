// The app launches this built extension in place of daemon.ts in v5-adapter mode. Its first
// argument is the selected Core v5 entry, and the remaining arguments are the daemon's own CLI.
import { pathToFileURL } from "node:url";
import { desktopNotes } from "./storage";

export { desktopNotes };

if (import.meta.main) {
  const entry = process.argv.splice(2, 1)[0];
  if (!entry) throw new Error("Core v5 entry required.");
  const daemon = await import(pathToFileURL(entry).href);
  if (typeof daemon.runCli !== "function") throw new Error("This Core v5 build does not support desktop Notes.");
  await daemon.runCli(desktopNotes);
}
