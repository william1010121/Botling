import { join } from "node:path";
import { z } from "zod";
import { pilotId, type PilotMachine } from "../../contract/pilot";
import { stateFile } from "../../core/state-file";
import { sshPilotTarget, validateSshTarget } from "./ssh";

type Machine = PilotMachine & { target?: NonNullable<ReturnType<typeof validateSshTarget>> };
const envMachine = "ssh-env";
const machine = z.strictObject({
  id: pilotId.refine((id) => id !== "local" && id !== envMachine),
  label: z.string().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/u),
  host: z.string(),
  port: z.union([z.string(), z.int()]).default(22),
  socket: z.string(),
}).transform(({ id, label, host, port, socket }, ctx) => {
  const target = validateSshTarget(host, socket, String(port));
  if (target) return { id, label, target };
  ctx.addIssue({ code: "custom", message: "Invalid core pilot SSH configuration." });
  return z.NEVER;
});

const config = z.array(machine).max(32).refine((rows) => new Set(rows.map(({ id }) => id)).size === rows.length);

export function loadPilotMachines(profile: string, env: NodeJS.ProcessEnv) {
  const legacy = sshPilotTarget(env);
  const configured = stateFile({
    path: join(profile, "machines.json"), schema: config, fallback: () => [], onCorrupt: "fallback",
  }).read();
  const registry = new Map<string, Machine>([["local", { id: "local", label: "本機" }]]);
  for (const entry of configured) registry.set(entry.id, entry);
  // The existing environment settings still select the original SSH destination at launch.
  if (legacy) registry.set(envMachine, { id: envMachine, label: legacy.host, target: legacy });
  return { registry, defaultMachine: legacy ? envMachine : "local" };
}
