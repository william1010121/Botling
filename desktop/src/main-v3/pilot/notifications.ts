import { pilotBots, pilotSnapshot, type PilotInput, type PilotMachineEvent, type PilotResult } from "../../contract/pilot";
import { eventCenter } from "../../contract/pilot-surfaces";

type Notice = "approval" | "decision" | "incident";

interface NotificationsHost {
  post(input: PilotInput): Promise<PilotResult>;
  setBadge(label: string): void;
  isFocused(): boolean;
  show(notice: Notice, activate: () => void): void;
  activate(): void;
}

type ProjectNotices = {
  approvals?: Set<string>;
  decisions?: Set<string>;
  deliveries?: Set<string>;
  cursor?: number;
};

export function pilotNotifications(host: NotificationsHost) {
  const projects = new Map<string, ProjectNotices>();
  const changed = new Set<string>();
  let full = false;
  let initialized = false;
  let surfaces = false;
  let online = false;
  let closed = false;
  let epoch = 0;
  let running: Promise<void> | undefined;
  let badge = "";

  function updateBadge() {
    const count = [...projects.values()].reduce((total, { approvals, decisions }) =>
      total + (approvals?.size ?? 0) + (decisions?.size ?? 0), 0);
    const label = count ? String(count) : "";
    if (label !== badge) host.setBadge(badge = label);
  }

  function notify(shown: Set<Notice>, notice: Notice, ids: Set<string>, prior?: Set<string>) {
    // Startup seeds the badge without replaying historical notifications.
    if (!prior || shown.has(notice) || host.isFocused()) return;
    for (const id of ids) if (!prior.has(id)) {
      shown.add(notice);
      host.show(notice, () => { if (!closed) host.activate(); });
      return;
    }
  }

  async function refreshProject(id: string, current: () => boolean, shown: Set<Notice>) {
    const [snapshot, center] = await Promise.all([
      host.post({ type: "snapshot", id }),
      surfaces ? host.post({ type: "eventCenter", id }) : undefined,
    ]);
    if (!current()) return;
    if (!snapshot.ok && snapshot.status === 404) {
      projects.delete(id);
      return;
    }
    const previous = projects.get(id) ?? (initialized
      ? { approvals: new Set<string>(), decisions: new Set<string>(), deliveries: new Set<string>(), cursor: 0 } : {});
    const row = { ...previous };
    const activity = snapshot.ok && pilotSnapshot.safeParse(snapshot.value);
    if (activity && activity.success && activity.data.project.id === id) {
      row.approvals = new Set(activity.data.approvals.map(({ id }) => id));
      notify(shown, "approval", row.approvals, previous.approvals);
    }
    const centerPage = center?.ok && eventCenter.safeParse(center.value);
    if (centerPage && centerPage.success && centerPage.data.projectId === id) {
      const { pending, entries, cursor } = centerPage.data;
      row.decisions = new Set(pending.map(({ id }) => id));
      notify(shown, "decision", row.decisions, previous.decisions);
      const since = previous.cursor;
      const incidents = entries.filter((entry) => entry.priority === 0);
      const recent = new Set(incidents.filter(({ seq }) => since === undefined || seq > since)
        .map(({ deliveryId }) => deliveryId));
      notify(shown, "incident", recent, cursor >= (since ?? 0) ? previous.deliveries : undefined);
      row.deliveries = new Set(cursor >= (since ?? 0) ? previous.deliveries : undefined);
      for (const { deliveryId } of incidents) row.deliveries.add(deliveryId);
      row.cursor = cursor;
    }
    if (!surfaces) {
      row.decisions = undefined;
      row.deliveries = undefined;
      row.cursor = undefined;
    }
    projects.set(id, row);
  }

  async function drain() {
    // Defer to let all callers of event() join the same drain, even when no read is needed.
    await Promise.resolve();
    try {
      while (online && (full || changed.size)) await refresh();
    } finally {
      running = undefined;
    }
  }

  async function refresh() {
    const version = epoch;
    const current = () => online && epoch === version;
    let ids = [...changed];
    changed.clear();
    let listed = false;
    if (full) {
      full = false;
      const result = await host.post({ type: "bots" });
      if (!current()) return;
      const inventory = result.ok && pilotBots.safeParse(result.value);
      if (inventory && inventory.success) {
        listed = true;
        ids = inventory.data.map(({ id }) => id);
        const known = new Set(ids);
        for (const id of projects.keys()) if (!known.has(id)) projects.delete(id);
      }
    }
    const shown = new Set<Notice>();
    for (const id of ids) {
      if (!current()) break;
      await refreshProject(id, current, shown);
    }
    if (current()) {
      initialized ||= listed;
      updateBadge();
    }
  }

  return {
    event(event: PilotMachineEvent): Promise<void> | undefined {
      if (closed || event.machineId !== "local") return;
      if (event.type === "offline") {
        online = false;
        epoch++;
        return;
      }
      if (event.type === "ready") {
        online = true;
        surfaces = event.surfaces === true;
      }
      if (!online || event.type === "plugins") return;
      if (event.type === "changed") for (const id of event.projectIds) changed.add(id);
      else full = true;
      // Keep a single refresh in flight. Changes during reads get another pass.
      return running ??= drain();
    },
    close() {
      closed = true;
      online = false;
      projects.clear();
      updateBadge();
    },
  };
}

export const pilotNotificationBody: Record<Notice, string> = {
  approval: "有新的請求等待你的回覆或核准。",
  decision: "有新的決策等待處理。",
  incident: "有新的緊急事件。",
};
