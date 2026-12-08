import type { Command, PluginsView } from "../../contract";
import type { RequestVia } from "../../contract/request-via";
import { ok, type Answer } from "./answer";
import type { ProgramData } from "./plugin-data";
import type { PluginCompat } from "./plugin-compat";
import type { PluginPrograms } from "./plugin-programs";

interface Host {
  compat: PluginCompat | null;
  programs: PluginPrograms | undefined;
  data: ProgramData;
  local: boolean;
  plugins(): PluginsView;
}

/** Only the top-level renderer or CLI can submit an installed plugin's grant. */
export function dispatchProgram(cmd: Command, via: RequestVia | undefined, host: Host): Promise<Answer | null> | null {
  const { compat, programs, data, local } = host;
  if (local && (cmd.type === "plugins.list" || cmd.type === "plugins.web")) programs?.checkRevisions();
  if (local && cmd.type === "plugin.grant" && via === undefined) return programs?.decide(cmd) ?? null;
  if (local && via === undefined && (cmd.type === "plugins.remove" || (cmd.type === "plugins.enable" && !cmd.enabled))) {
    return programs?.revokeApproval(cmd.name).then((result) => result?.ok ? ok(host.plugins()) : result) ?? null;
  }
  if (local && cmd.type === "plugins.failed" && programs && compat?.serves(cmd.name)) {
    compat.failed(cmd.name, cmd.message);
    data.revoke(cmd.name);
    return programs.revoke(cmd.name).then(() => null);
  }
  if (!programs || (cmd.type !== "plugins.call" && cmd.type !== "plugins.command")) return null;
  const owner = cmd.type === "plugins.command" && cmd.name === undefined ? compat?.owner(cmd.id) : null;
  return programs.call(owner ? { ...cmd, name: owner } : cmd, via?.plugin);
}
