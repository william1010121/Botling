import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { PilotInput, PilotPlugin, PilotSnapshot, PilotTarget } from "../../contract/pilot";
import {
  duelSurface, eventCenter, noteContribution, researchSurface, surfaceCatalog, surfaceRoute, surfaceView,
  type SurfaceCatalog, type SurfaceRoute,
} from "../../contract/pilot-surfaces";
import { ErrorText, usePilotActions } from "./actions";
import { Icon } from "../icons";
import { DuelView } from "./duel";
import { EventCenterView, SourceLink } from "./event-center";
import { frameKey, PilotFrame, views } from "./frames";
import { ResearchView } from "./research";
import { RoutinesView } from "./routines";
import {
  chatSurface, eventBreakdown, eventSurface, noCursor, pageCursor, routinesSurface, routeHash,
  useSurfacePages, type SurfaceConnection,
} from "./surface-data";
import { surfaceIcons, surfaceTitles } from "./surface-text";
import { ThreadDrawer } from "./thread";

type Tab = SurfaceCatalog[number];
type PluginViews = ReturnType<typeof views>;

function SurfaceContent({ entry, route, connection, plugins, open, thread, setThread }: {
  entry: Tab; route: SurfaceRoute; connection: SurfaceConnection; plugins: PluginViews;
  open(target: PilotTarget): void; thread: boolean; setThread(open: boolean): void;
}) {
  const { post } = usePilotActions();
  const { projectId: id, surfaceId, entityId } = route;
  const request = useCallback((before?: string) =>
    ({ type: "surfaceView" as const, id, target: { surfaceId }, before }), [id, surfaceId]);
  const scoped = useCallback(() =>
    ({ type: "surfaceView" as const, id, target: { surfaceId, entityId } }), [id, surfaceId, entityId]);
  const page = useSurfacePages(surfaceView, request, pageCursor<string>, connection);
  const focused = useSurfacePages(surfaceView, scoped, noCursor, { ...connection, online: connection.online && !!entityId });
  useEffect(() => {
    if (entityId) setThread(true);
  }, [route, entityId, setThread]);
  const entries = [...new Map([...page.pages, ...focused.pages].flatMap((snapshot) => snapshot.state)
    .map((row) => [row.id, row])).values()];
  const tab = entry.view;
  const frame = tab?.kind === "frame" ? plugins.find((view) => view.pluginId === tab.pluginId &&
    view.revision === tab.revision && view.contribution === tab.contribution && view.entry === tab.entry) : undefined;
  const drawerRoute = { projectId: id, surfaceId, entityId };
  const title = surfaceTitles.get(surfaceId) ?? entry.title;
  const showView = page.pages.length > 0;
  return <>
    <div className={thread ? "surface-layout has-thread" : "surface-layout"}>
      <div className="surface-scroll">
        <ErrorText status={page.error ?? focused.error} />
        {(page.error || focused.error) && <button className="soft-button" disabled={!connection.online} onClick={() => {
          page.retry();
          focused.retry();
        }}><Icon name="refresh" size={13} />重新載入</button>}
        {showView && surfaceId === researchSurface &&
          <ResearchView entities={entries} selected={entityId} open={open} />}
        {showView && surfaceId === duelSurface &&
          <DuelView projectId={id} enabled={connection.online && !page.error} entities={entries} selected={entityId} open={open} />}
        {showView && frame && <PilotFrame key={frameKey(frame)} projectId={id} view={frame} post={post} />}
        {showView && !frame && surfaceId !== researchSurface && surfaceId !== duelSurface &&
          <p className="empty-note">可在此 Surface 的對話中繼續工作。</p>}
        {showView && page.pages[0].links.length > 0 && <details className="link-list">
          <summary>相關連結</summary>
          {page.pages[0].links.map(({ seq, refs, summary }) => <div className="link-row" key={seq}>
            <span>{summary}</span>
            {refs.map((ref, index) => ref.available ? <SourceLink key={index} target={ref} open={open} />
              : <small key={index}>來源無法存取</small>)}
          </div>)}
        </details>}
        {page.more && <button className="soft-button" disabled={!connection.online || page.loading} onClick={page.more}>載入更多項目</button>}
      </div>
      {thread && <ThreadDrawer key={routeHash(drawerRoute)} route={drawerRoute} title={title}
        connection={connection} close={() => setThread(false)} clearScope={() => open({ surfaceId })} />}
    </div>
  </>;
}

export function SurfaceShell({ route, connection, surfaces, plugins, navigate, floor, approvals, permissions, children }: {
  route: SurfaceRoute; connection: SurfaceConnection; surfaces: boolean; plugins: PilotPlugin[];
  navigate(route: SurfaceRoute): void;
  approvals: PilotSnapshot["approvals"]; permissions: PilotSnapshot["permissions"];
  /** Shown under every page except Chat (whose composer carries it): the project's pin row. */
  floor?: ReactNode;
  children(duel: { enabled: boolean; open(target: PilotTarget): void }): ReactNode;
}) {
  const { post } = usePilotActions();
  const [legacyTab, setLegacyTab] = useState<{ key: string; hash: string }>();
  const [error, setError] = useState<number>();
  const [thread, setThread] = useState(Boolean(route.entityId));
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const navigation = useRef(0);
  const { projectId, surfaceId } = route;
  const hash = routeHash(route);
  const available = { ...connection, online: connection.online && surfaces };
  const request = useCallback(() => ({ type: "surfaceCatalog", id: projectId }) satisfies PilotInput, [projectId]);
  const events = useCallback(() => ({ type: "eventCenter", id: projectId }) satisfies PilotInput, [projectId]);
  const catalog = useSurfacePages(surfaceCatalog, request, noCursor, available);
  const center = useSurfacePages(eventCenter, events, pageCursor<number>, available);
  const rows = catalog.pages[0] ?? [];
  const entry = rows.find((row) => row.surfaceId === surfaceId);
  const pluginViews = views(plugins, "tabs");
  const noteFrame = pluginViews.find((frame) => frame.contribution === noteContribution);
  const noteSurface = rows.find((row) => row.view?.kind === "frame" && row.view.contribution === noteContribution)?.surfaceId ??
    noteFrame?.pluginId ?? "note";
  const reserved = new Set([chatSurface, noteSurface, researchSurface, duelSurface, eventSurface, routinesSurface]);
  const legacy = pluginViews.filter((frame) => !rows.some((row) => row.view?.kind === "frame" &&
    row.view.pluginId === frame.pluginId && row.view.contribution === frame.contribution) && frame !== noteFrame);
  const frame = legacyTab?.hash === hash ? legacy.find((view) => frameKey(view) === legacyTab.key) : undefined;
  const inChat = surfaceId === chatSurface && !frame;
  const [p0, p1, p2] = eventBreakdown(center.pages[0], seen, approvals.length);
  const badge = p0 + p1 + p2;
  const level = p0 ? 0 : p1 ? 1 : 2;
  const specialSurface = surfaceId === chatSurface || surfaceId === eventSurface || surfaceId === routinesSurface;
  const drawerAvailable = surfaces && !frame && !specialSurface && entry?.granted === true;
  const markSeen = useCallback((ids: string[]) => setSeen((prior) => {
    const next = new Set([...prior, ...ids].slice(-2048));
    return next.size === prior.size && ids.every((id) => prior.has(id)) ? prior : next;
  }), []);

  useEffect(() => {
    setError(undefined);
    return () => { navigation.current++; };
  }, [hash]);

  function switchTab(surfaceId: string, tab?: string) {
    navigation.current++;
    if (surfaceId !== route.surfaceId || route.entityId) navigate({ projectId, surfaceId });
    setError(undefined);
    setLegacyTab(tab ? { key: tab, hash: routeHash({ projectId, surfaceId }) } : undefined);
  }

  async function open(target: PilotTarget) {
    const sequence = ++navigation.current;
    const origin = location.hash;
    setError(undefined);
    const result = await post({ type: "surfaceOpen", id: projectId, target: {
      surfaceId: target.surfaceId, entityId: target.entityId,
    } });
    if (sequence !== navigation.current || origin !== location.hash) return;
    if (!result.ok) { setError(result.status); return; }
    const parsed = surfaceRoute.safeParse(result.value);
    if (!parsed.success) { setError(502); return; }
    setLegacyTab(undefined);
    navigate(parsed.data);
  }

  function tabButton(id: string, title = surfaceTitles.get(id) ?? id, icon = surfaceIcons.get(id) ?? (id === noteSurface ? "doc" : "grid")) {
    return <button key={id} type="button" aria-pressed={id === surfaceId && !frame} title={title} aria-label={title}
      onClick={() => switchTab(id)}><Icon name={icon} size={15} /><span className="tab-label">{title}</span></button>;
  }

  const crumbIcon = surfaceIcons.get(surfaceId);
  return <>
    <div className="surface-bar">
      <div className="surface-crumb">
        {!inChat && !frame && <>
          {crumbIcon && <Icon name={crumbIcon} size={14} />}
          <span className="crumb-title">{surfaceTitles.get(surfaceId) ?? entry?.title ?? surfaceId}</span>
          {route.entityId && <button type="button" className="scope-chip" title="回到整個 Surface" aria-label="回到整個 Surface"
            onClick={() => void open({ surfaceId })}>
            <span className="scope-chip-id">{route.entityId}</span><Icon name="xmark" size={11} />
          </button>}
        </>}
      </div>
      <nav className="board-switch surface-switch" aria-label="專案工作頁">
        {tabButton(chatSurface)}
        {tabButton(noteSurface, "Note", "doc")}
        {tabButton(researchSurface)}
        {tabButton(duelSurface)}
        {rows.filter((row) => !reserved.has(row.surfaceId)).map((row) => tabButton(row.surfaceId, row.title))}
        {legacy.map((view) => <button key={frameKey(view)} aria-pressed={frame === view} title={view.title}
          onClick={() => switchTab(chatSurface, frameKey(view))}><Icon name="grid" size={15} /><span className="tab-label">{view.title}</span></button>)}
        <button type="button" aria-label="AI Event Center" title={badge > 0 ? `AI Event Center · P0 ${p0} · P1 ${p1} · P2 ${p2}` : "AI Event Center"}
          aria-pressed={surfaceId === eventSurface} onClick={() => switchTab(eventSurface)}>
          <Icon name="bell" size={15} /><span className="tab-label">AI Event Center</span>
          {badge > 0 && <span className="event-badge" data-level={level} aria-label={badge + " 筆待處理"}>{badge}</span>}
        </button>
        <button type="button" aria-label="Routines" title="Routines" aria-pressed={surfaceId === routinesSurface}
          onClick={() => switchTab(routinesSurface)}><Icon name="clock" size={15} /><span className="tab-label">Routines</span></button>
      </nav>
      <div className="surface-bar-end">
        {drawerAvailable && <button type="button" className="bar-icon" aria-label="切換 Surface 對話" title="切換 Surface 主 Bot 對話"
          aria-expanded={thread} aria-pressed={thread} onClick={() => setThread(!thread)}><Icon name="sidebarRight" size={16} /></button>}
      </div>
    </div>
    <ErrorText status={error} />
    {inChat ? children({ enabled: available.online && rows.some((row) => row.surfaceId === duelSurface && row.granted), open }) :
      frame && surfaceId === chatSurface ? <PilotFrame key={frameKey(frame)} view={frame} projectId={projectId} post={post} /> :
      surfaceId === routinesSurface ? <div className="surface-scroll"><RoutinesView id={projectId} connection={connection} /></div> :
      surfaceId === noteSurface && !surfaces && noteFrame ?
        <PilotFrame key={frameKey(noteFrame)} view={noteFrame} projectId={projectId} post={post} /> :
      surfaceId === eventSurface ? <div className="surface-scroll">
        <EventCenterView id={projectId} connection={available} open={open} markSeen={markSeen}
          approvals={approvals} approvalPermissions={permissions} approvalOnline={connection.online} />
      </div> :
      !surfaces ? <p className="empty-note">此連線未啟用 Surface OS。</p> :
      entry?.granted ? <SurfaceContent key={surfaceId} entry={entry} route={route} thread={thread} setThread={setThread}
        connection={available} plugins={pluginViews} open={open} /> :
      catalog.error ? <><ErrorText status={catalog.error} />
        <button className="soft-button" onClick={catalog.retry} disabled={!connection.online}><Icon name="refresh" size={13} />重新載入工作頁</button></> :
      catalog.pages.length > 0 ? <p className="empty-note">{entry ? "這個專案尚未授權此 Surface。" : "此 Surface 未載入。"}</p> :
      <p className="empty-note" role="status">{connection.online ? "載入工作頁…" : "等待連線…"}</p>}
    {!inChat && floor}
  </>;
}
