import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { PilotInput, PilotPlugin, PilotTarget } from "../../contract/pilot";
import {
  duelSurface, eventCenter, noteContribution, researchSurface, surfaceCatalog, surfaceRoute, surfaceView,
  type SurfaceCatalog, type SurfaceRoute,
} from "../../contract/pilot-surfaces";
import { ErrorText, usePilotActions } from "./actions";
import { DuelView } from "./duel";
import { EventCenterView, SourceLink } from "./event-center";
import { frameKey, PilotFrame, views } from "./frames";
import { ResearchView } from "./research";
import { RoutinesView } from "./routines";
import {
  chatSurface, eventBadge, eventSurface, noCursor, pageCursor, routinesSurface, routeHash,
  useSurfacePages, type SurfaceConnection,
} from "./surface-data";
import { surfaceTitles } from "./surface-text";
import { ThreadDrawer } from "./thread";

type Tab = SurfaceCatalog[number];
type PluginViews = ReturnType<typeof views>;

function SurfaceContent({ entry, route, connection, plugins, open }: {
  entry: Tab; route: SurfaceRoute; connection: SurfaceConnection; plugins: PluginViews;
  open(target: PilotTarget): void;
}) {
  const { post } = usePilotActions();
  const { projectId: id, surfaceId, entityId } = route;
  const [thread, setThread] = useState(Boolean(entityId));
  const request = useCallback((before?: string) =>
    ({ type: "surfaceView" as const, id, target: { surfaceId }, before }), [id, surfaceId]);
  const scoped = useCallback(() =>
    ({ type: "surfaceView" as const, id, target: { surfaceId, entityId } }), [id, surfaceId, entityId]);
  const page = useSurfacePages(surfaceView, request, pageCursor<string>, connection);
  const focused = useSurfacePages(surfaceView, scoped, noCursor, { ...connection, online: connection.online && !!entityId });
  useEffect(() => {
    if (entityId) setThread(true);
  }, [route, entityId]);
  const entries = [...new Map([...page.pages, ...focused.pages].flatMap((snapshot) => snapshot.state)
    .map((row) => [row.id, row])).values()];
  const tab = entry.view;
  const frame = tab?.kind === "frame" ? plugins.find((view) => view.pluginId === tab.pluginId &&
    view.revision === tab.revision && view.contribution === tab.contribution && view.entry === tab.entry) : undefined;
  const drawerRoute = { projectId: id, surfaceId, entityId };
  const title = surfaceTitles.get(surfaceId) ?? entry.title;
  const showView = page.pages.length > 0;
  return <>
    <div className="surface-toolbar">
      {entityId && <button onClick={() => open({ surfaceId })}>整個 Surface</button>}
      <button aria-label="切換 Surface 對話" title="切換 Surface 對話" aria-expanded={thread}
        onClick={() => setThread(!thread)}>☰</button>
    </div>
    <div className={thread ? "surface-layout has-thread" : "surface-layout"}>
      <div className="surface-scroll">
        <ErrorText status={page.error ?? focused.error} />
        {(page.error || focused.error) && <button disabled={!connection.online} onClick={() => {
          page.retry();
          focused.retry();
        }}>重新載入</button>}
        {showView && surfaceId === researchSurface &&
          <ResearchView entities={entries} selected={entityId} open={open} />}
        {showView && surfaceId === duelSurface &&
          <DuelView projectId={id} enabled={connection.online && !page.error} entities={entries} selected={entityId} open={open} />}
        {showView && frame && <PilotFrame key={frameKey(frame)} projectId={id} view={frame} post={post} />}
        {showView && !frame && surfaceId !== researchSurface && surfaceId !== duelSurface &&
          <p>可在此 Surface 的對話中繼續工作。</p>}
        {showView && page.pages[0].links.length > 0 && <details>
          <summary>相關連結</summary>
          {page.pages[0].links.map(({ seq, refs, summary }) => <div key={seq}>
            {summary}
            {refs.map((ref, index) => ref.available ? <SourceLink key={index} target={ref} open={open} />
              : <small key={index}>來源無法存取</small>)}
          </div>)}
        </details>}
        {page.more && <button disabled={!connection.online || page.loading} onClick={page.more}>載入更多項目</button>}
      </div>
      {thread && <ThreadDrawer key={routeHash(drawerRoute)} route={drawerRoute} title={title}
        connection={connection} close={() => setThread(false)} />}
    </div>
  </>;
}

export function SurfaceShell({ route, connection, surfaces, plugins, navigate, children }: {
  route: SurfaceRoute; connection: SurfaceConnection; surfaces: boolean; plugins: PilotPlugin[];
  navigate(route: SurfaceRoute): void;
  children(duel: { enabled: boolean; open(target: PilotTarget): void }): ReactNode;
}) {
  const { post } = usePilotActions();
  const [legacyTab, setLegacyTab] = useState<{ key: string; hash: string }>();
  const [error, setError] = useState<number>();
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
  const badge = eventBadge(center.pages[0], seen);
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

  function tabButton(id: string, title = surfaceTitles.get(id) ?? id) {
    return <button key={id} type="button" aria-pressed={id === surfaceId && !frame} onClick={() => switchTab(id)}>{title}</button>;
  }

  return <>
    <nav className="tabs surface-tabs" aria-label="專案工作頁">
      {tabButton(chatSurface)}
      {tabButton(noteSurface, "Note")}
      {tabButton(researchSurface)}
      {tabButton(duelSurface)}
      {rows.filter((row) => !reserved.has(row.surfaceId)).map((row) => tabButton(row.surfaceId, row.title))}
      {legacy.map((view) => <button key={frameKey(view)} aria-pressed={frame === view}
        onClick={() => switchTab(chatSurface, frameKey(view))}>{view.title}</button>)}
      <button aria-label="AI Event Center" title="AI Event Center" aria-pressed={surfaceId === eventSurface}
        onClick={() => switchTab(eventSurface)}>♧{badge > 0 && <span className="event-badge" aria-label={badge + " 筆待處理"}>
          {badge}
        </span>}</button>
      <button aria-label="Routines" title="Routines" aria-pressed={surfaceId === routinesSurface}
        onClick={() => switchTab(routinesSurface)}>◷</button>
    </nav>
    <ErrorText status={error} />
    {inChat ? children({ enabled: available.online && rows.some((row) => row.surfaceId === duelSurface && row.granted), open }) :
      frame && surfaceId === chatSurface ? <PilotFrame key={frameKey(frame)} view={frame} projectId={projectId} post={post} /> :
      surfaceId === routinesSurface ? <div className="surface-scroll"><RoutinesView id={projectId} connection={connection} /></div> :
      surfaceId === noteSurface && !surfaces && noteFrame ?
        <PilotFrame key={frameKey(noteFrame)} view={noteFrame} projectId={projectId} post={post} /> :
      !surfaces ? <p>此連線未啟用 Surface OS。</p> :
      surfaceId === eventSurface ? <div className="surface-scroll">
        <EventCenterView id={projectId} connection={available} open={open} markSeen={markSeen} />
      </div> :
      entry?.granted ? <SurfaceContent key={surfaceId} entry={entry} route={route}
        connection={available} plugins={pluginViews} open={open} /> :
      catalog.error ? <><ErrorText status={catalog.error} />
        <button onClick={catalog.retry} disabled={!connection.online}>重新載入工作頁</button></> :
      catalog.pages.length > 0 ? <p>{entry ? "這個專案尚未授權此 Surface。" : "此 Surface 未載入。"}</p> :
      <p role="status">{connection.online ? "載入工作頁…" : "等待連線…"}</p>}
  </>;
}
