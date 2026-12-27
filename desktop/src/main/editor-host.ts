// Main owns the native input surface and establishes it before the opening window is revealed.
import {Menu,WebContentsView,clipboard,ipcMain,type BrowserWindow,type MenuItemConstructorOptions,type WebContents,type IpcMainEvent,type IpcMainInvokeEvent,type WebFrameMain} from 'electron';
import {isAbsolute,join} from 'node:path';
import {z} from 'zod';
import {ClipboardImageBytes,ClipboardImageName,OLD_SERVICE_MESSAGE} from '../contract/clipboard-image';
import {BotId} from '../contract/views';
import {withStagedClipboardImage} from '../core/clipboard-image';
import {EditorHostBoundary} from './editor-host-boundary';
import {EDITOR_CHANNEL,EDITOR_URL,isInlineVisualUrl} from '../editor-host-wire';
import {editCommandFor,pageMenuItems,type EditCommand,type PageMenuEntry} from './browser-edit';
import type {ChatLayer} from './window-capture';
const hosts=new Map<WebContents,{loaded:boolean}>(),owners=new Set<WebContents>(),reloaders=new Map<WebContents,()=>Promise<boolean>>(),layers=new Map<WebContents,()=>ChatLayer|null>();
export const hasNativeEditorHost=(owner:WebContents)=>owners.has(owner);
/** The native chat view's own contents (the main chat, botling-chat://chat): one of the app's own pages, as the shell is. */
export const isNativeEditorHost=(contents:WebContents)=>hosts.has(contents);
/** True once the file waits; false, or the app's own words for why it does not. */
export type Attached = boolean | string;
/** The core's refusal reaches main as `Not sent: … (<code>: <text>)`. Only that text is shown: an `internal`
 * error or a system message (no code) may name paths. */
export function attachAnswer(answer:{ok:true}|{ok:false;error:{message:string}}):Attached {
 if(!answer.ok && answer.error.message.includes(OLD_SERVICE_MESSAGE))return OLD_SERVICE_MESSAGE;
 return answer.ok || (/\((?:bad_request|not_found|conflict|forbidden): (.+)\)$/s.exec(answer.error.message)?.[1] ?? false);
}
type AttachmentHandler = (event:IpcMainInvokeEvent,value:unknown)=>Promise<Attached>;
const attachmentHandlers = new Map<WebContents, { drop: AttachmentHandler; clipboardImage: AttachmentHandler }>();
let attachmentChannels = false;
function listenForAttachments(): void {
 if(attachmentChannels || typeof ipcMain.handle !== 'function') return;
 attachmentChannels = true;
 ipcMain.handle(EDITOR_CHANNEL.drop,(event,value)=>attachmentHandlers.get(event.sender)?.drop(event,value)??false);
 ipcMain.handle(EDITOR_CHANNEL.clipboardImage,(event,value)=>attachmentHandlers.get(event.sender)?.clipboardImage(event,value)??false);
}
const ClipboardImageRequest = z.strictObject({
 stamp:z.unknown(),botID:BotId,name:ClipboardImageName,bytes:ClipboardImageBytes,
});
/** Clipboard shortcuts handled directly on the native chat WebContentsView.
 * selectAll / undo / redo stay untouched so CodeMirror 6 in Web/src/composer.ts keeps its own handling. */
const CHAT_CLIPBOARD_COMMANDS=new Set<EditCommand>(['copy','cut','paste','pasteAndMatchStyle']);
const toMenuTemplate=(items:PageMenuEntry[]):MenuItemConstructorOptions[]=>items.map(item=>item==='separator'
 ?{type:'separator' as const}
 :{label:item.label,enabled:item.enabled,accelerator:item.accelerator,registerAccelerator:false,click:()=>item.run()});
export interface NativeEditorOptions {
 /** A file dropped on the chat, by the path the editor's preload read from the dropped File; true once it waits in the input box. */
 onDroppedFile?:(botId:string,path:string,clipboard?:true)=>Promise<Attached>;
 /** Local core's transient incoming folder, where clipboard bytes are staged before the path command. */
 clipboardIncoming?:string;
 /** The view's own background (the app's ground for the current look, app-theme.ts windowBackground): what shows before its page draws. */
 background?:()=>string;
 /** Platform for edit shortcuts and context-menu accelerators (defaults to process.platform). */
 platform?:NodeJS.Platform|string;
 /** The app log: each loss of the chat view's process is written there with its reason. */
 note?:(text:string)=>void;
}
/** A lost chat view is replaced at most this many times a minute per window; after that it waits for a Reload. */
const CRASH_LIMIT=3,CRASH_WINDOW_MS=60_000;
const crashes=new WeakMap<BrowserWindow,number[]>();
/** Each live view's background painter; syncNativeEditorBackgrounds runs them when the look changes. */
const painters=new Set<()=>void>();
/** Paint every native chat view's background again (the app's look changed: nativeTheme `updated`). Without it the view shows
 * Chromium's white before its page draws: on reveal, after another window covered it, or after it was hidden under a shell overlay. */
export const syncNativeEditorBackgrounds=()=>{for(const paint of painters)paint();};
/** Reload Chat Page: a fresh chat document (new chat.js/css, new preload) in the same native view.
 * The shell sees unbound, then bound with a new document generation, and pushes state again. */
export const reloadNativeEditor=(owner:WebContents):Promise<boolean>=>reloaders.get(owner)?.()??Promise.resolve(false);
/** The native chat as drawn over its shell right now (window-capture.ts), or null when it is not showing. */
export const nativeEditorLayer=(owner:WebContents):ChatLayer|null=>layers.get(owner)?.()??null;
const card=(url:string,host:string)=>{try{const u=new URL(url);return u.protocol==='botling-card:'&&u.host===host&&!u.username&&!u.password;}catch{return false;}};
export function nativeEditorNavigation(contents:WebContents,details:{isMainFrame:boolean;url:string;frame?:WebFrameMain|null;initiator?:WebFrameMain|null}):boolean|null {
 const host=hosts.get(contents);if(!host)return null;
 if(details.isMainFrame)return !host.loaded&&details.url===EDITOR_URL;
 const root=contents.mainFrame,parent=details.frame?.parent,initiator=details.initiator;
 if(isInlineVisualUrl(details.url))return parent===root&&initiator===root;
 if(card(details.url,'page'))return parent===root&&(!initiator||initiator===root);
 if(card(details.url,'preview'))return !!parent&&parent.parent===root&&card(parent.url,'page')&&(!initiator||initiator===parent);
 return false;
}
/** The shell measures in CSS pixels; a zoomed shell (Cmd-minus) scales them to window DIPs. */
/** The floating chat panel's corner radius (styles.css .float-backdrop and chat-frame/frame.css draw the same). */
export const FLOAT_RADIUS=12;
export function editorBounds(value:unknown,size:{width:number;height:number},zoom=1):Electron.Rectangle|null {
 if(!value||typeof value!=='object')return null;const v=value as Record<string,unknown>,keys=['x','y','width','height'];
 if(Object.keys(v).length!==4||keys.some(k=>typeof v[k]!=='number'||!Number.isFinite(v[k])))return null;
 if(!Number.isFinite(zoom)||zoom<=0)return null;
 const r=Object.fromEntries(keys.map(k=>[k,Math.round((v[k] as number)*zoom)])) as unknown as Electron.Rectangle;
 // Rounding a zoomed rect may overshoot the window edge by a pixel; anything more is refused below.
 if(r.x+r.width===size.width+1)r.width--;if(r.y+r.height===size.height+1)r.height--;
 return r.x>=0&&r.y>=0&&r.width>0&&r.height>0&&r.x+r.width<=size.width&&r.y+r.height<=size.height?r:null;
}
/** One unprivileged root editor, bound to its shell. No renderer-callable mount or key replay.
 * The caller uses revealWhenReady to gate window reveal on editor state and authenticated layout. */
export function prepareNativeEditorHost(owner:BrowserWindow,desktopRoot:string,ownerReady:Promise<void>,preloadDirectory=join(desktopRoot,'out/preload'),options:NativeEditorOptions={}){
 if(owner.isVisible())throw new Error('Prepare the native editor before window reveal');
 return buildNativeEditorHost(owner,desktopRoot,ownerReady,preloadDirectory,options);
}
/** `restoreKeys`: this view replaces one that had the keyboard when its process went. */
function buildNativeEditorHost(owner:BrowserWindow,desktopRoot:string,ownerReady:Promise<void>,preloadDirectory:string,options:NativeEditorOptions,restoreKeys=false){
 const view=new WebContentsView({webPreferences:{preload:join(preloadDirectory,'editor-host.cjs'),additionalArguments:['--botling-editor-host=1'],sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,nodeIntegrationInWorker:false,webSecurity:true,allowRunningInsecureContent:false,navigateOnDragDrop:false,spellcheck:false}});
 let laidOut=false,initialized=false,closed=false,occluded=false,wasFocused=false,snapshotRevision=0;
 let snapshotTimer:ReturnType<typeof setTimeout>|undefined;
 let snapshotDirty=false,captureInFlight=false,lastCaptureAt=-Infinity;
 let lastBounds:Electron.Rectangle|undefined;
 let cornerRadius=0;
 let settleInitial!:(ready:boolean)=>void;
 const initial=new Promise<boolean>(resolve=>{settleInitial=resolve;});
 const checkInitial=()=>{if(laidOut&&initialized)settleInitial(true);};
 const contents=view.webContents,ownerContents=owner.webContents,boundary=new EditorHostBoundary(),host={loaded:false};hosts.set(contents,host);owners.add(ownerContents);view.setBounds({x:0,y:0,width:0,height:0});
 const paint=()=>{const color=options.background?.();if(color)view.setBackgroundColor(color);};paint();painters.add(paint);
 owner.contentView.addChildView(view);
 // Whether the keyboard is here, kept from the events: a lost process may no longer answer isFocused.
 let hasKeys=false;contents.on('focus',()=>{hasKeys=true;});contents.on('blur',()=>{hasKeys=false;});
 contents.setWindowOpenHandler(()=>({action:'deny'}));contents.on('will-attach-webview',event=>event.preventDefault());
 const platform=options.platform??process.platform;
 // The macOS Edit menu targets the shell's WebContents, not child WebContentsViews. Intercept only clipboard
 // shortcuts here so Cmd+C/X/V/Shift+V reach Blink directly (firing DOM copy/paste for ccb-latex and attachments)
 // while Cmd+A / Cmd+Z / Shift+Cmd+Z stay with CodeMirror 6 in the composer.
 contents.on('before-input-event',(event,input)=>{
  const command=editCommandFor(input,platform);
  if(!command||!CHAT_CLIPBOARD_COMMANDS.has(command)||contents.isDestroyed())return;
  event.preventDefault();
  contents[command]();
 });
 contents.on('context-menu',(_event,params)=>{
  if(owner.isDestroyed()||contents.isDestroyed())return;
  const items=pageMenuItems(params,contents,text=>clipboard.writeText(text),platform);
  if(items.length===0)return;
  Menu.buildFromTemplate(toMenuTemplate(items)).popup({window:owner});
 });
 const up=(event:IpcMainEvent,packet:unknown)=>{const route=boundary.route('up',event,packet);if(!route)return;
  const message=route.packet.message as {botling?:string;chatId?:unknown;revision?:number};
  if(message.botling==='hostObservation'&&message.chatId!==null&&(message.revision ?? 0)>0){initialized=true;checkInitial();if(occluded)invalidateSnapshot();}
  owner.webContents.send(EDITOR_CHANNEL.shell,route.packet);
 };
 const down=(event:IpcMainEvent,packet:unknown)=>{const route=boundary.route('down',event,packet);if(!route)return;
  // Only the authenticated shell can request an explicit return from search to the composer.
  if((route.packet.message as {botling?:string}).botling==='focus'){if(!laidOut||!owner.isVisible())return;contents.focus();}
  contents.send(EDITOR_CHANNEL.down,route.packet);
 };
 const snapshot=(image:string|null)=>{
  if(lastStamp&&!owner.webContents.isDestroyed())owner.webContents.send(EDITOR_CHANNEL.snapshot,{stamp:lastStamp,image,revision:snapshotRevision});
 };
 const stopSnapshots=()=>{clearTimeout(snapshotTimer);snapshotTimer=undefined;snapshotDirty=false;snapshotRevision++;};
 // Capture once on cover, then only after applied chat state or changed bounds. Coalesce bursts
 // without postponing the next capture, never overlap captures, and keep the 1s cap across covers.
 const scheduleSnapshot=()=>{
  if(closed||!occluded||!snapshotDirty||captureInFlight||snapshotTimer!==undefined)return;
  const delay=Math.max(0,1000-(Date.now()-lastCaptureAt));
  if(delay===0)void captureSnapshot();
  else snapshotTimer=setTimeout(()=>{snapshotTimer=undefined;void captureSnapshot();},delay);
 };
 // Revision belongs to the cover lifetime. Streaming state may dirty the next capture while
 // the current one is in flight; it must still be displayable so active streams cannot starve it.
 const invalidateSnapshot=()=>{snapshotDirty=true;scheduleSnapshot();};
 const captureSnapshot=async()=>{
  if(closed||!occluded||!snapshotDirty||captureInFlight)return;
  snapshotDirty=false;captureInFlight=true;lastCaptureAt=Date.now();
  const revision=snapshotRevision;
  try{
   const image=await contents.capturePage(undefined,{stayHidden:true,stayAwake:false});
   if(!closed&&occluded&&revision===snapshotRevision&&!image.isEmpty())snapshot(image.toDataURL());
  }catch{/* A crash may have disposed this view; shell reveal must remain independent. */}
  finally{captureInFlight=false;scheduleSnapshot();}
 };
 /** Another native view of this window (a web page beside the chat) has the keyboard. */
 const pageHasKeys=()=>owner.contentView.children.some(child=>child!==view&&(child as Partial<WebContentsView>).webContents?.isFocused());
 const layout=(event:IpcMainEvent,value:any)=>{
  if(boundary.receiver('down',event,value?.stamp)!==contents)return;
  if(value.snapshotReady!==undefined){
   // Hide only after the shell has decoded the matching pixels. A closed overlay's late ACK
   // cannot hide a restored editor. The snapshot is display-only and cannot receive input.
   if(occluded&&value.snapshotReady===snapshotRevision)view.setVisible(false);
   return;
  }
  if(value.bounds===null){
   stopSnapshots();restoreKeys=false;occluded=false;wasFocused=false;laidOut=false;view.setVisible(false);view.setBounds({x:0,y:0,width:0,height:0});snapshot(null);
   if(owner.isVisible()&&contents.isFocused())owner.webContents.focus();return;
  }
  const bounds=editorBounds(value.bounds,owner.getContentBounds(),ownerContents.getZoomFactor());if(!bounds)return;
  const boundsChanged=!lastBounds||(['x','y','width','height'] as const).some(key=>lastBounds![key]!==bounds[key]);
  lastBounds=bounds;if(!htmlFullscreen)view.setBounds(bounds);
  // Floating over a page (the renderer's FloatingChat), the chat is a panel with rounded corners; laid out in its
  // column, square.
  const radius=value.rounded===true?FLOAT_RADIUS:0;if(radius!==cornerRadius){cornerRadius=radius;if(!htmlFullscreen)view.setBorderRadius(radius);}
  if(value.occluded===true){
   restoreKeys=false;
   if(!occluded)wasFocused=contents.isFocused();
   // A press or a key opened this cover: the keyboard goes to the shell at once, so an Esc before the snapshot is
   // decoded reaches the overlay. An overlay that hovering alone brought up leaves typing (and composition) alone.
   // It is asked before the view hides (hiding takes first responder from it, so a later cover takes the keyboard the
   // chat had if neither page holds it now), and only within the app's focused window: focusing a WebContents brings
   // its window forward.
   if(value.hoverOnly!==true&&owner.isVisible()&&owner.isFocused()&&(contents.isFocused()||(wasFocused&&!ownerContents.isFocused()&&!pageHasKeys())))owner.webContents.focus();
   // Quick settings must be usable before capture/PNG decode (or the 1s capture budget).
   // The snapshot fills the background asynchronously; other overlays keep their handoff.
   if(value.revealImmediately===true)view.setVisible(false);
   if(!occluded){occluded=true;laidOut=false;stopSnapshots();invalidateSnapshot();}
   else if(boundsChanged)invalidateSnapshot();
  }else{
   const restoreFocus=occluded&&wasFocused;
   wasFocused=false;
   stopSnapshots();occluded=false;view.setVisible(true);snapshot(null);laidOut=true;checkInitial();
   if(restoreFocus&&owner.isFocused())contents.focus();
   // Only within the app's own focused window, and never out of a field of the shell or of a web page beside it.
   if(restoreKeys){restoreKeys=false;if(owner.isFocused()&&!ownerContents.isFocused()&&!pageHasKeys())contents.focus();}
  }
 };

 // Only the bound editor's own root frame (its preload) can attach a dropped file, and only by an absolute path.
 const dropped=async(event:IpcMainInvokeEvent,value:unknown):Promise<boolean>=>{
  const v=value as {stamp?:unknown;botID?:unknown;path?:unknown}|null;
  if(closed||!v||typeof v!=='object'||Object.keys(v).length!==3||boundary.receiver('up',event,v.stamp)!==ownerContents)return false;
  if(typeof v.botID!=='string'||!v.botID||v.botID.length>160||typeof v.path!=='string'||!isAbsolute(v.path)||v.path.length>4096||!options.onDroppedFile)return false;
  try{return (await options.onDroppedFile(v.botID,v.path))===true;}catch{return false;}
 };
 let clipboardBusy = false;
 const clipboardImage: AttachmentHandler = async(event,value)=>{
  const parsed = ClipboardImageRequest.safeParse(value);
  if(!parsed.success || clipboardBusy || !options.clipboardIncoming || !options.onDroppedFile) return false;
  const {stamp,botID,name,bytes} = parsed.data;
  const authorized = () => !closed && boundary.receiver('up',event,stamp) === ownerContents;
  if(!authorized()) return false;
  const attach = options.onDroppedFile;
  clipboardBusy = true;
  try {
   return await withStagedClipboardImage(options.clipboardIncoming,name,bytes,authorized,path=>attach(botID,path,true));
  } catch {
   return false;
  } finally { clipboardBusy = false; }
 };
 // A video in the chat going fullscreen: the view, laid out over the chat column, fills the window
 // (Electron makes the window itself fullscreen) and goes back to its layout when the video leaves it.
 let htmlFullscreen=false;
 const fillWindow=()=>{if(htmlFullscreen&&!owner.isDestroyed()){const {width,height}=owner.getContentBounds();view.setBounds({x:0,y:0,width,height});}};
 const enterFullscreen=()=>{htmlFullscreen=true;if(cornerRadius)view.setBorderRadius(0);fillWindow();};
 const leaveFullscreen=()=>{if(!htmlFullscreen)return;htmlFullscreen=false;if(lastBounds)view.setBounds(lastBounds);if(cornerRadius)view.setBorderRadius(cornerRadius);};
 contents.on('enter-html-full-screen',enterFullscreen);contents.on('leave-html-full-screen',leaveFullscreen);owner.on('resize',fillWindow);
 attachmentHandlers.set(contents,{drop:dropped,clipboardImage});listenForAttachments();
 ipcMain.on(EDITOR_CHANNEL.up,up);ipcMain.on(EDITOR_CHANNEL.down,down);ipcMain.on(EDITOR_CHANNEL.layout,layout);
 let surfaceId:string|undefined,lastStamp:import('../editor-host-wire').EditorStamp|undefined;
 const invalidateOwner=()=>{boundary.revoke(owner.webContents);if(lastStamp&&!contents.isDestroyed())contents.send(EDITOR_CHANNEL.unbound,lastStamp);};
 const bindOwner=()=>{if(closed||!host.loaded||owner.isDestroyed())return;boundary.revoke(owner.webContents);const stamp=boundary.bind(owner.webContents,contents,surfaceId);surfaceId=stamp.surfaceId;lastStamp=stamp;owner.webContents.send(EDITOR_CHANNEL.bound,stamp);contents.send(EDITOR_CHANNEL.bound,stamp);return stamp;};
 const ownerNavigation=(details:{isMainFrame:boolean})=>{if(details.isMainFrame){stopSnapshots();occluded=false;wasFocused=false;laidOut=false;initialized=false;view.setBounds({x:0,y:0,width:0,height:0});view.setVisible(false);if(owner.isVisible()&&contents.isFocused())owner.webContents.focus();invalidateOwner();}};
 const editorNavigation=(details:{isMainFrame:boolean})=>{if(details.isMainFrame&&host.loaded)dispose();};
 const ownerLoaded=()=>{if(host.loaded){try{bindOwner();}catch(error){unbound(error);}}};
 const dispose=()=>{if(closed)return;closed=true;painters.delete(paint);stopSnapshots();settleInitial(false);if(lastStamp&&!ownerContents.isDestroyed())ownerContents.send(EDITOR_CHANNEL.unbound,lastStamp);boundary.revoke(contents);owner.removeListener('closed',dispose);owner.removeListener('resize',fillWindow);hosts.delete(contents);attachmentHandlers.delete(contents);owners.delete(ownerContents);reloaders.delete(ownerContents);layers.delete(ownerContents);ownerContents.removeListener('did-start-navigation',ownerNavigation);ownerContents.removeListener('did-finish-load',ownerLoaded);ipcMain.removeListener(EDITOR_CHANNEL.up,up);ipcMain.removeListener(EDITOR_CHANNEL.down,down);ipcMain.removeListener(EDITOR_CHANNEL.layout,layout);if(!owner.isDestroyed())owner.contentView.removeChildView(view);if(!contents.isDestroyed())contents.close();};
 owner.webContents.on('did-start-navigation',ownerNavigation);owner.webContents.on('did-finish-load',ownerLoaded);contents.on('did-start-navigation',editorNavigation);
 // The chat's process ended under it (crash, out of memory, killed): a new view takes its place. A page that dies
 // again and again waits for a Reload (View → Reload or Reload Chat Page) instead of looping.
 const replace=(keys=false)=>{if(!owner.isDestroyed()&&!owners.has(ownerContents))buildNativeEditorHost(owner,desktopRoot,Promise.resolve(),preloadDirectory,options,keys);};
 // With no chat view left, the next load of the shell or Reload Chat Page makes one.
 const arm=()=>{
  if(owner.isDestroyed())return;
  const forget=()=>{ownerContents.removeListener('did-finish-load',revive);reloaders.delete(ownerContents);owner.removeListener('closed',forget);};
  const revive=()=>{forget();replace();};
  ownerContents.on('did-finish-load',revive);owner.once('closed',forget);
  reloaders.set(ownerContents,()=>{revive();return Promise.resolve(true);});
 };
 // The view could not load or bind (the shell's process was gone too): drop it, and keep a way back.
 const unbound=(error:unknown)=>{if(closed)return;options.note?.(`chat view could not bind: ${String(error)}`);dispose();arm();};
 const gone=(_event:unknown,details:{reason:string;exitCode:number})=>{
  if(closed)return;
  options.note?.(`chat view process gone: ${details.reason} (exit ${details.exitCode})`);
  const keys=hasKeys||contents.isFocused();
  dispose();
  if(owner.isDestroyed())return;
  const now=Date.now(),recent=(crashes.get(owner)??[]).filter(time=>now-time<CRASH_WINDOW_MS);
  // Not inside Electron's own crash event.
  if(recent.length<CRASH_LIMIT){crashes.set(owner,[...recent,now]);setImmediate(replace,keys);return;}
  arm();
 };
 owner.once('closed',dispose);contents.once('render-process-gone',gone);contents.once('destroyed',dispose);
 const ready=Promise.all([ownerReady,contents.loadURL(EDITOR_URL)]).then(()=>{if(closed||owner.isDestroyed())throw new Error('Editor owner closed before binding');host.loaded=true;return bindOwner()!;});
 /** `painted`: the shell has drawn its first frame; with it the window shows at once, without the chat. */
 const revealWhenReady=async(hidden:boolean,painted?:Promise<unknown>)=>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  // Core boot, update recovery or the first snapshot can fail independently of the shell.
  // Never let those dependencies (or editor disposal) suppress the window indefinitely.
  const late=new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),3000);});
  const shell=painted?.then(()=>false,()=>false);
  const inputReady=await Promise.race([initial,late,...(shell?[shell]:[])]);
  clearTimeout(timer);
  if(owner.isDestroyed()||hidden)return false;
  const usable=()=>!closed&&laidOut&&initialized&&!contents.isDestroyed();
  const ownInput=inputReady&&usable();
  if(ownInput)contents.focus();
  owner.show();
  if(ownInput)contents.focus();
  // The box takes the keyboard when the chat arrives, unless the user has used the window or left it meanwhile.
  else if(!inputReady&&!closed)focusWhenReady(usable);
  return true;
 };
 const focusWhenReady=(usable:()=>boolean)=>{
  let touched=false;
  const key=()=>{touched=true;};
  const pointer=(_event:unknown,input:{type:string})=>{if(input.type==='mouseDown')touched=true;};
  ownerContents.on('before-input-event',key);ownerContents.on('input-event',pointer);
  void initial.then(ready=>{
   if(ownerContents.isDestroyed())return;
   ownerContents.removeListener('before-input-event',key);ownerContents.removeListener('input-event',pointer);
   // Focusing a WebContents brings its window forward: only within the app's focused window.
   if(ready&&!touched&&usable()&&!owner.isDestroyed()&&owner.isFocused()&&!pageHasKeys())contents.focus();
  });
 };

 // Only main starts this navigation; any other main-frame navigation of the editor still disposes it.
 // The view, its bounds and the window's layout stay; chat state comes back from the core via the shell.
 let reloading:Promise<boolean>|undefined;
 const reload=():Promise<boolean>=>{
  if(reloading)return reloading;
  if(closed||!host.loaded||contents.isDestroyed())return Promise.resolve(false);
  const hadFocus=contents.isFocused();
  host.loaded=false;boundary.revoke(contents);if(lastStamp&&!ownerContents.isDestroyed())ownerContents.send(EDITOR_CHANNEL.unbound,lastStamp);
  // loadURL of the same URL can reuse renderer memory-cache scripts even after
  // session.clearCache(). Hot install must replace chat.js before the new shell runs.
  const loaded=new Promise<void>((resolve,reject)=>{
   const cleanup=()=>{clearTimeout(timer);contents.removeListener('did-finish-load',finished);contents.removeListener('did-fail-load',failed);contents.removeListener('destroyed',destroyed);};
   const finished=()=>{cleanup();resolve();};
   const failed=(_event:Electron.Event,code:number,description:string,_url:string,main:boolean)=>{if(main){cleanup();reject(new Error(`Chat reload failed (${code}): ${description}`));}};
   const destroyed=()=>{cleanup();reject(new Error('Chat closed during reload'));};
   const timer=setTimeout(()=>{cleanup();reject(new Error('Chat reload timed out'));},30_000);
   contents.once('did-finish-load',finished);contents.on('did-fail-load',failed);contents.once('destroyed',destroyed);
   try{contents.reloadIgnoringCache();}catch(error){cleanup();reject(error);}
  });
  reloading=loaded.then(()=>{
   if(closed||owner.isDestroyed())return false;
   host.loaded=true;
   // A shell that is itself mid-navigation is bound again by its own did-finish-load.
   try{bindOwner();}catch{/* ownerLoaded rebinds */}
   if(hadFocus&&laidOut&&owner.isVisible())contents.focus();
   return true;
  },error=>{unbound(error);return false;}).finally(()=>{reloading=undefined;});
  return reloading;
 };
 reloaders.set(ownerContents,reload);
 // Only a laid-out, uncovered view is on screen; its bounds are window DIPs, as the shell's own capture.
 layers.set(ownerContents,()=>closed||!laidOut||occluded||!lastBounds||contents.isDestroyed()?null
  :{bounds:{...lastBounds},capture:()=>contents.capturePage(undefined,{stayHidden:true,stayAwake:false})});
 void ready.catch(unbound);return{view,ready,dispose,revealWhenReady,reload};
}
