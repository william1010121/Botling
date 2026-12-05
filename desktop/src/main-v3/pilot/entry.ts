import { app } from "electron";
import { runPilot } from "./main";

if (process.argv.includes("--core-v5") || process.env.BOTLING_CORE_V5 === "1") {
  void runPilot().catch(() => app.exit(1));
} else {
  process.stderr.write("Start Botling Core Pilot with --core-v5 or BOTLING_CORE_V5=1.\n");
  app.exit(2);
}
