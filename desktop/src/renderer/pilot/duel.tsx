import { useState, type FormEvent } from "react";
import { duelData, duelReceipt, duelSurface, type SurfaceEntity } from "../../contract/pilot-surfaces";
import type { PilotTarget } from "../../contract/pilot";
import { Icon } from "../icons";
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
    <div className="actions"><button className="primary-button" disabled={!enabled || write.busy || !(pending || (title.trim() && brief.trim()))}>
      <Icon name={pending ? "refresh" : "duel"} size={13} />{pending ? "重試" : "建立計畫"}</button></div>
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
  return <article className="surface-card duel-card" data-selected={selected} data-status={status}>
    <header className="duel-head">
      <span className="duel-mark" aria-hidden="true"><Icon name="duel" size={14} /></span>
      <button className="card-title" onClick={() => open(target)} title="在對話中帶入這個場次">{title}</button>
      <span className="status-pill" data-status={status === "plan" ? "decision" : "ready"}>{status === "plan" ? "計畫" : "已確認"}</span>
    </header>
    <p className="plain-copy">{brief}</p>
    {row.refs.length > 0 && <div className="evidence-row">
      {row.refs.map((ref, index) => ref.available ? <SourceLink target={ref} key={index} open={open} />
        : <small className="evidence-missing" key={index}>來源無法存取</small>)}
    </div>}
    {row.command && <div className="duel-job" data-status={row.command.status}>
      <small className="turn-status" data-status={row.command.status}>{row.command.exitPending ? "等待引擎退出" : jobLabel[row.command.status]}</small>
      {row.command.report && <div className="duel-report"><MessageText row={{ id: 1, role: "coordinator", text: row.command.report }} /></div>}
    </div>}
    {status === "plan" && <div className="actions">
      <button className="primary-button" disabled={!enabled || write.busy || confirmed} onClick={async () => {
        if (!enabled || confirmed) return;
        const result = await write.run(() => ({
          type: "duelConfirm", id: projectId, target, expectedVersion: version, requestId: crypto.randomUUID(),
        }));
        if (result?.ok) setConfirmed(true);
      }}><Icon name={confirmed ? "check" : write.pending ? "refresh" : "play"} size={13} />{confirmed ? "已確認" : write.pending ? "重試確認" : "確認並開始"}</button>
    </div>}
    {write.error === 409 && <p role="status" className="empty-note">請核對場次版本及專案的 Surface 引擎設定。</p>}
    <ErrorText status={write.error} />
  </article>;
}

export function DuelView({ projectId, enabled, entities, selected, open }: {
  projectId: string; enabled: boolean; entities: SurfaceEntity[]; selected?: string; open(target: PilotTarget): void;
}) {
  const [creating, setCreating] = useState(false);
  const plans = entities.flatMap((row) => {
    const parsed = duelData.safeParse(row.data);
    return parsed.success ? [{ row, data: parsed.data }] : [];
  });
  return <div className="duel-page">
    <section className="panel" aria-label="場次">
      <header className="panel-head"><Icon name="duel" size={14} /><h2>場次</h2><span className="count">{plans.length}</span><span className="grow" />
        <button className="bar-icon" aria-label="建立場次" title="建立場次" aria-expanded={creating} aria-pressed={creating}
          onClick={() => setCreating(!creating)}><Icon name={creating ? "xmark" : "plus"} size={15} /></button>
      </header>
      {creating && <DuelCreate projectId={projectId} enabled={enabled} created={(target) => { setCreating(false); open(target); }} />}
      {!entities.length && <p className="empty-note">尚無場次。</p>}
      <div className="duel-grid">
        {plans.map(({ row, data }) => <DuelPlan key={row.id + ":" + row.version} row={row} {...data}
          selected={selected === row.id} enabled={enabled} open={open} />)}
      </div>
    </section>
  </div>;
}
