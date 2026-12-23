// Compact External MCP opt-in block in BotPanelSettings (Claude heads only).
// Reuses existing settings-group/row/tag/link/switch classes (UI-02, L-030) and guards double-taps via ref (L-007).
import { useEffect, useRef, useState } from "react";
import { Kept, useLastAnswer, type LastAnswer } from "./last-answer";
import type { ExternalMcpServerView, ExternalMcpView } from "../contract";
import type { Client } from "./client";
import { externalMcpWords } from "./external-mcp-text";
import { Group, Row, why } from "./settings-controls";

/** Runtime guard: returns false for unrelated fake/legacy responses so BotSettings tests stay unaffected. */
export function isExternalMcpView(value: unknown): value is ExternalMcpView {
  const view = value as Partial<ExternalMcpView> | null | undefined;
  return !!view && typeof view.botId === "string" && typeof view.max === "number" && Array.isArray(view.servers);
}

function RefreshIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.2 8A5.2 5.2 0 1 1 11.7 4.3M13.2 2.5v2.8h-2.8" />
    </svg>
  );
}

export function useExternalMcp(client: Client, botId: string, enabled: boolean, onProblem: (problem: string | null) => void): LastAnswer<ExternalMcpView> {
  return useLastAnswer(client, `externalMcp.view:${botId}`, () => client.request({ type: "externalMcp.view", botId }), isExternalMcpView,
    { enabled, onError: (failure, shown) => { if (shown && failure !== null) onProblem(why(failure)); } });
}

export function BotExternalMcp({
  client,
  botId,
  lang,
  onProblem,
  answer: asked,
}: {
  client: Client;
  botId: string;
  lang: string | null;
  onProblem: (problem: string | null) => void;
  /** Already asked for by the panel. */
  answer?: LastAnswer<ExternalMcpView>;
}) {
  const words = externalMcpWords(lang);
  const own = useExternalMcp(client, botId, !asked, onProblem);
  const answer = asked ?? own;
  const view = answer.view;
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  if (!view) return null;

  const activeCount = view.servers.filter((server) => server.trustState === "active").length;
  const enabledCount = view.servers.filter((server) => server.enabled).length;
  const full = enabledCount >= view.max;

  const refresh = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    onProblem(null);
    try {
      // A read that fails leaves the list and says why.
      await answer.refresh();
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const setServer = async (server: ExternalMcpServerView, on: boolean) => {
    if (!answer.fresh || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    onProblem(null);
    answer.drop();
    try {
      const done = await client.request({
        type: "externalMcp.setBot",
        botId,
        name: server.name,
        source: server.source,
        on,
        ...(on && server.configHash ? { configHash: server.configHash } : {}),
      });
      if (!answer.take(done)) await answer.refresh();
    } catch (failure) {
      if (alive.current) onProblem(why(failure));
      void answer.refresh();
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <Group
      title={words.title}
      className="bot-external-mcp"
      note={words.note}
      action={
        <span className="settings-group-action" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span className="settings-hint">{words.count(activeCount, view.max)}</span>
          <button
            type="button"
            className="settings-link"
            aria-label={words.refresh}
            title={words.refresh}
            disabled={busy}
            onClick={() => void refresh()}
          >
            <RefreshIcon />
          </button>
        </span>
      }
    >
      {view.servers.length === 0 && <Row label={words.none} />}
      {view.servers.map((server) => {
        const keyDetails = [
          server.envKeys.length ? `${words.envPrefix}: ${server.envKeys.join(", ")}` : "",
          server.headerKeys.length ? `${words.headersPrefix}: ${server.headerKeys.join(", ")}` : "",
        ].filter(Boolean).join(" · ");
        const statusHint = server.conflict
          ? server.conflict
          : server.trustState === "changed"
            ? words.changedHint
            : server.trustState === "missing"
              ? words.missingHint
              : "";
        return (
          <Row
            key={`${server.source}:${server.name}`}
            className={server.trustState === "active" ? "own" : undefined}
            label={
              <>
                {server.name}
                <span className="settings-tag">{words.sourceLabel[server.source]}</span>
                {server.transport !== "other" && <span className="settings-tag">{server.transport}</span>}
                {server.trustState === "changed" && <span className="settings-tag">{words.changedTag}</span>}
                {server.trustState === "missing" && <span className="settings-tag">{words.missingTag}</span>}
              </>
            }
            hint={
              server.summary || keyDetails || statusHint ? (
                <>
                  {server.summary && <div>{server.summary}</div>}
                  {keyDetails && <div>{keyDetails}</div>}
                  {statusHint && <div>{statusHint}</div>}
                </>
              ) : undefined
            }
          >
            <Kept fresh={answer.fresh} failed={answer.failed}>
              {server.trustState === "changed" && server.configHash && !server.conflict && (
                <button
                  type="button"
                  className="settings-link"
                  disabled={busy}
                  onClick={() => void setServer(server, true)}
                >
                  {words.retrust}
                </button>
              )}
              <input
                type="checkbox"
                role="switch"
                aria-label={words.toggle(server.name, server.source)}
                checked={server.enabled}
                disabled={busy || Boolean(server.conflict) || (!server.enabled && (full || !server.configHash))}
                onChange={(event) => void setServer(server, event.target.checked)}
              />
            </Kept>
          </Row>
        );
      })}
      {full && <Row label={<span className="settings-hint">{words.full}</span>} />}
    </Group>
  );
}
