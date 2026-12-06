import { useState, type FormEvent } from "react";
import { duelData, duelReceipt, duelSurface, type SurfaceEntity } from "../../contract/pilot-surfaces";
import type { PilotTarget } from "../../contract/pilot";
import { ErrorText, useDraft, useWrite } from "./actions";
import { MessageText } from "./chat";
import { SourceLink } from "./event-center";
import { jobLabel } from "./thread";

export function DuelCreate({ projectId, enabled, chatMessageId, initialBrief = "", created }: {
  projectId: string; enabled: boolean; chatMessageId?: number; initialBrief?: string;
  created(target: PilotTarget): void;
}) {
  const key = `duel-create:${projectId}:${chatMessageId ?? ""}`;
  const [title, setTitle] = useDraft(key + ":title");
  const [brief, setBrief] = useDraft(key + ":brief", initialBrief.slice(0, 2048));
  const write = useWrite(key);
  const pending = write.pending?.type === "duelCreate" ? write.pending : undefined;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!enabled || !(pending || (title.trim() && brief.trim()))) return;
    const result = await write.run(() => ({
      type: "duelCreate", id: projectId, requestId: crypto.randomUUID(),
      title: title.trim(), brief: brief.trim(), chatMessageId,
    }));
    if (!result?.ok) return;
    const receipt = duelReceipt.safeParse(result.value);
    if (receipt.success) {
      setTitle("");
      setBrief(initialBrief.slice(0, 2048));
      created(receipt.data.target);
    }
  }
  return <form className="duel-form" onSubmit={submit}>
    <input aria-label="場次名稱" placeholder="場次名稱" required maxLength={256} value={pending?.title ?? title}
      readOnly={write.busy || !!pending} onChange={(event) => setTitle(event.target.value)} />
    <textarea aria-label="設計需求" placeholder="設計需求" required maxLength={2048} rows={3} value={pending?.brief ?? brief}
      readOnly={write.busy || !!pending} onChange={(event) => setBrief(event.target.value)} />
    <div className="actions"><button disabled={!enabled || write.busy || !(pending || (title.trim() && brief.trim()))}>
      {pending ? "重試" : "建立計畫"}</button></div>
    <ErrorText status={write.error} />
  </form>;
}

function DuelPlan({ row, title, brief, status, selected, enabled, open }: {
  row: SurfaceEntity; title: string; brief: string; status: "plan" | "confirmed"; selected: boolean;
  enabled: boolean; open(target: PilotTarget): void;
}) {
  const { projectId, id: entityId, version } = row;
  const target = { surfaceId: duelSurface, entityId } as const;
  const write = useWrite(`duel-confirm:${projectId}:${entityId}:${version}`);
  const [confirmed, setConfirmed] = useState(false);
  return <article className="surface-card" data-selected={selected}>
    <button className="text-button" onClick={() => open(target)}>{title}</button>
    <p className="plain-copy">{brief}</p>
    {row.refs.map((ref, index) => ref.available ? <SourceLink target={ref} key={index} open={open} />
      : <small key={index}>來源無法存取</small>)}
    {row.command && <div>
      <small>{row.command.exitPending ? "等待引擎退出" : jobLabel[row.command.status]}</small>
      {row.command.report && <MessageText row={{ id: 1, role: "coordinator", text: row.command.report }} />}
    </div>}
    {status === "plan" && <div className="actions">
      <button disabled={!enabled || write.busy || confirmed} onClick={async () => {
        if (!enabled || confirmed) return;
        const result = await write.run(() => ({
          type: "duelConfirm", id: projectId, target, expectedVersion: version, requestId: crypto.randomUUID(),
        }));
        if (result?.ok) setConfirmed(true);
      }}>{confirmed ? "已確認" : write.pending ? "重試確認" : "確認並開始"}</button>
    </div>}
    {write.error === 409 && <p role="status">請核對場次版本及專案的 Surface 引擎設定。</p>}
    <ErrorText status={write.error} />
  </article>;
}

export function DuelView({ projectId, enabled, entities, selected, open }: {
  projectId: string; enabled: boolean; entities: SurfaceEntity[]; selected?: string; open(target: PilotTarget): void;
}) {
  return <>
    <details><summary>建立場次</summary><DuelCreate projectId={projectId} enabled={enabled} created={open} /></details>
    {!entities.length && <p>尚無場次。</p>}
    {entities.map((row) => {
      const parsed = duelData.safeParse(row.data);
      return parsed.success && <DuelPlan key={row.id + ":" + row.version} row={row} {...parsed.data}
        selected={selected === row.id} enabled={enabled} open={open} />;
    })}
  </>;
}
