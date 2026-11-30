import type { ComponentProps } from "react";
import { formatCombo, type commandBindings } from "../../contract/shortcuts";
import { BottomPanels } from "../BottomPanels";
import type { Client } from "../client";
import { focusComposer } from "../rail-parts";
import { shellPlatform } from "../shortcut-labels";
import type { WorkspaceView } from "../store";

export interface BottomRegionProps {
  client: Client;
  view: WorkspaceView;
  botId: string | undefined;
  /** The span in the chat header's right end that a panel's toggle draws into. */
  toggleHost: HTMLSpanElement | null;
  pluginKeys: ReturnType<typeof commandBindings>;
  onBuiltin: ComponentProps<typeof BottomPanels>["onBuiltin"];
  onKey: ComponentProps<typeof BottomPanels>["onKey"];
  ask: ComponentProps<typeof BottomPanels>["ask"];
}

/** The bottom panels (the `bottomPanel` views of plugins such as the Terminal): drawn from `app/bottom` (shell/regions.tsx), where the page hands them in (`regions.bottom`). */
export function BottomRegion({ client, view, botId, toggleHost, pluginKeys, onBuiltin, onKey, ask }: BottomRegionProps) {
  return (
    <BottomPanels client={client} panels={view.plugins?.bottomPanels ?? []} toggleHost={toggleHost} onHide={focusComposer} botId={botId} botIds={view.bots.map(b => b.id)}
      shortcutFor={(command) => (command && pluginKeys[command] ? formatCombo(pluginKeys[command]!, shellPlatform()) : "")} onBuiltin={onBuiltin} onKey={onKey} components={view.components}
        bots={view.bots} ask={ask} />
  );
}
