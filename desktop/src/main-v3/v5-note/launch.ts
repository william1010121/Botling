// The app launches this built extension in place of daemon.ts in v5-adapter mode. Its first
// argument is the selected Core v5 entry, and the remaining arguments are the daemon's own CLI.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { desktopNotes } from "./storage";

export { desktopNotes };

if (import.meta.main) {
  const entry = process.argv.splice(2, 1)[0];
  if (!entry) throw new Error("Core v5 entry required.");
  const daemon = await import(pathToFileURL(entry).href);
  if (typeof daemon.runCli === "function") await daemon.runCli(desktopNotes);
  else {
    console.error("This Core v5 build starts without the desktop Note extension.");
    const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: "inherit" });
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    process.on("SIGINT", () => child.kill("SIGINT"));
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  }
}
