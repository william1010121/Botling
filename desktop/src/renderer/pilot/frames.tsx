import { useContext, useLayoutEffect, useRef, useState } from "react";
import type { PilotBridge, PilotFrameRecord, PilotPlugin } from "../../contract/pilot";
import { pilotFrameOrigin } from "../../contract/pilot-wire";
import { PilotActions } from "./actions";
import { PluginSandboxFrame } from "../plugin-sandbox-frame";
import { connectPilotFrame, type FrameScope, type PendingCall } from "./frame-channel";

type Slot = FrameScope["slot"];
type FrameView = {
  pluginId: string;
  revision: string;
  slot: Slot;
  contribution: string;
  entry: string;
  title: string;
  commands: readonly string[];
};

export function views(plugins: readonly PilotPlugin[], slot: Slot): FrameView[] {
  return plugins.flatMap(({ pluginId, revision, ui }) => (ui?.[slot] ?? []).flatMap((item) =>
    item.entry ? [{
      pluginId, revision, slot, contribution: item.id, entry: item.entry,
      title: item.title ?? item.id, commands: item.commands ?? [],
    }] : []));
}

export function frameKey(view: FrameView) {
  return [view.pluginId, view.revision, view.slot, view.contribution].join(":");
}

export function PilotFrame({ view, projectId, record, post }: {
  view: FrameView; projectId: string; record?: PilotFrameRecord; post: PilotBridge["post"];
}) {
  const machineId = useContext(PilotActions)?.machineId ?? "local";
  const frame = useRef<HTMLIFrameElement>(null);
  const channel = useRef<ReturnType<typeof connectPilotFrame>>(null);
  const [pending, setPending] = useState<PendingCall>();
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    let loaded = false;
    function load() {
      channel.current?.close();
      channel.current = null;
      setPending(undefined);
      setBusy(false);
      const target = node?.contentWindow;
      if (!target || loaded) return;
      loaded = true;
      channel.current = connectPilotFrame(target, {
        type: "frameCall", projectId, instance: record?.id,
        pluginId: view.pluginId, revision: view.revision, slot: view.slot, contribution: view.contribution,
      }, view.commands, record?.data ?? null, setPending);
    }
    node.addEventListener("load", load);
    return () => {
      node.removeEventListener("load", load);
      channel.current?.close();
      channel.current = null;
    };
  }, [machineId, projectId, view.pluginId, view.revision, view.slot, view.contribution, record?.id]);

  async function decide(allow: boolean) {
    if (!pending || busy) return;
    const connection = channel.current;
    if (!connection) return;
    setBusy(true);
    try {
      const result = allow ? await post(pending.call) : { ok: false as const, status: 403 };
      connection.reply(pending.id, result);
    } finally {
      if (channel.current === connection) {
        setBusy(false);
        setPending((current) => current === pending ? undefined : current);
      }
    }
  }

  return <div className="plugin-frame">
    <PluginSandboxFrame frameRef={frame} className="pilot-frame" title={view.title}
      url={`${pilotFrameOrigin}/${machineId}/${view.pluginId}/${view.revision}/${view.entry}`} />
    {pending && <div className="actions">
      <span>{view.title} 要執行 {pending.call.command}</span>
      <button className="option-button" data-result="approved" disabled={busy} onClick={() => void decide(true)}>允許</button>
      <button className="option-button" data-result="rejected" disabled={busy} onClick={() => void decide(false)}>拒絕</button>
    </div>}
  </div>;
}

export function PilotFrameRecordView({ record, plugins, projectId, post }: {
  record: PilotFrameRecord; plugins: readonly PilotPlugin[]; projectId: string; post: PilotBridge["post"];
}) {
  const match = views(plugins, record.slot).find((view) => view.pluginId === record.pluginId &&
    view.revision === record.revision && view.contribution === record.contribution);
  return match ? <PilotFrame key={frameKey(match)} view={match} record={record} projectId={projectId} post={post} />
    : <p>{record.fallback}</p>;
}
