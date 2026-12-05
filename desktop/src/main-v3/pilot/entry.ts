import { app } from "electron";
import { usePilot } from "./launch";
import { runPilot } from "./main";

const smoke = process.argv.includes("--core-pilot-smoke");
if (smoke || usePilot(process.argv, process.env)) {
  void runPilot({ smoke }).catch(() => app.exit(1));
} else {
  process.stderr.write("Start Botling Core Pilot with --core-v5 or BOTLING_CORE_V5=1.\n");
  app.exit(2);
}
