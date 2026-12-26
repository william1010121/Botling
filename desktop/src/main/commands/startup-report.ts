// `botling:startup-mark`: the app page says it has its first snapshot, and that it has drawn it. Only those two names
// are taken, with no detail, and only from the app page itself (origin.ts), so nothing else reaches `startup.log`.
import { APP_ORIGIN, createAppFrameGuard, type AppFrameEvent } from "./origin";

export const PAGE_STARTUP_MARKS: ReadonlySet<string> = new Set(["snapshot.renderer", "snapshot.painted"]);

export function createStartupMarkHandler(deps: {
  appContents: ReadonlySet<number>;
  note(entry: string): void;
  mark(name: string): void;
}): (event: AppFrameEvent, name: unknown) => void {
  const fromAppFrame = createAppFrameGuard({ appContents: deps.appContents, appOrigin: APP_ORIGIN, note: deps.note });
  return (event, name) => {
    if (fromAppFrame(event) && typeof name === "string" && PAGE_STARTUP_MARKS.has(name)) deps.mark(name);
  };
}
