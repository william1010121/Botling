import { pickAttachments } from "./composer-transport";
// Runs before the Web/src chat page: the page talks to "the app" through WebKit's
// `webkit.messageHandlers.ccb.postMessage` (Web/src/bridge.ts). Here that goes to the app page
// (the React shell) instead, which owns the contract client.
import { isReportAction } from "./report-action";
import { nativeChat, toShell } from "./transport";
import { keepDraft, keptDraftStore } from "./draft-keep";
import { clickOpensOutside } from "../../browser-wire";

// Chromium exposes the event currently dispatching this synchronous bridge call. A component's
// postMessage is a MessageEvent in a separate dispatch, so it cannot inherit a prior click.
function userLink(url:unknown):boolean {
 const event=window.event;
 return event instanceof MouseEvent && event.type==='click' && event.isTrusted
   && (event.target as Element|null)?.closest<HTMLElement>('[data-url]')?.dataset.url===url;
}
// A report card's Show in Finder button (Web/src/report-button.ts) is the user's press too, as its Open button is: the core
// then accepts every report the card can be drawn for (a notice's, another author's). Other reveals stay as they were.
function reportReveal(url:unknown):boolean {
 return userLink(url) && !!(window.event!.target as Element).closest('.report-reveal');
}
// A ticket step's floating report (Web/src/ticket-step.ts) loads its report as the user's own press.
function userClick():boolean {
 const event=window.event;
 return event instanceof MouseEvent && event.type==='click' && event.isTrusted;
}
// A node of a chart pinned to a ticket (component-frames.ts `open-step`): the card's frame passed on the user's own press
// in it, and only that ticket's steps may be asked for.
function cardStep(frame:(HTMLIFrameElement & {ccbTicket?:string})|null|undefined,ticket:unknown):boolean {
 const event=window.event;
 return event instanceof MessageEvent && (event.data as {ccb?:unknown}|null)?.ccb==='open-step'
   && !!frame?.ccbTicket && frame.ccbTicket===ticket && navigator.userActivation?.isActive===true;
}
// A file drag out of the chat (Web/src/lightbox.ts dragFile) comes only from the user's own drag of the link that names it.
function userDrag(url:unknown):boolean {
 const event=window.event;
 return typeof DragEvent!=='undefined' && event instanceof DragEvent && event.type==='dragstart' && event.isTrusted
   && (event.target as Element|null)?.closest<HTMLElement>('[data-url]')?.dataset.url===url;
}
(window as unknown as { webkit: unknown }).webkit = Object.freeze({
  messageHandlers: Object.freeze({
    ccb: Object.freeze({
      postMessage(action: unknown) {
        if ((action as { type?: string })?.type === "pickFiles") { pickAttachments(); return; }
        const value = action as {type?:unknown;url?:unknown} | null;
        if (value?.type === "dragFile" && !userDrag(value.url)) return;
        // Mirrored for a reload or restart (draft-keep.ts); the app still receives the action as before.
        if (nativeChat && value?.type === "draft") keepDraft(keptDraftStore(), (value as { botID?: unknown }).botID as string, value as { text?: unknown; cursor?: unknown } as { text: unknown; cursor: unknown });
        const event=window.event;
        const component=event instanceof MessageEvent?[...document.querySelectorAll<HTMLIFrameElement>('iframe.component-frame')].find(frame=>frame.contentWindow===event.source):null;
        const linkSource = (value?.type === "openURL" || value?.type === "openReport") && userLink(value.url) || value?.type === "revealFile" && reportReveal(value.url)
          || value?.type === "openTicketStep" && (userClick() || cardStep(component, (value as { ticket?: unknown }).ticket)) ? "user" : "component";
        // A web link clicked with ⌘ opens in the default browser; a plain click in the app's browser pane.
        const linkExternal = linkSource === "user" && event instanceof MouseEvent && clickOpensOutside(event, /Mac/i.test(navigator.platform) ? "darwin" : "other");
        const linkPinId=component?(component as HTMLIFrameElement & {ccbPin?:string}).ccbPin:undefined;
        const linkMessageId=component&&!linkPinId?(component.closest<HTMLElement>('.row[data-id]')?.dataset.id||'unattributed-component'):undefined;
        return toShell({ botling: "action", action: action as {type:string;[key:string]:unknown}, linkSource, reportPreview: isReportAction(component, value), ...(linkExternal ? { linkExternal: true } : {}), ...(linkMessageId?{linkMessageId}:{}), ...(linkPinId?{linkPinId}:{}) });
      },
    }),
  }),
});
export {};
