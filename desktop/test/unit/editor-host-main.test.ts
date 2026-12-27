import {afterEach,expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {basename,join} from 'node:path';
import {readFile,readdir,stat,writeFile} from 'node:fs/promises';
import {MAX_CLIPBOARD_IMAGE_BYTES} from '../../src/contract/clipboard-image';
import {expectSameBytes,tempDir} from '../helpers';
import {Menu,clipboard,ipcMain,type MenuItem,type MenuItemConstructorOptions,type NativeImage} from 'electron';
import {attachAnswer,prepareNativeEditorHost,nativeEditorNavigation,editorBounds,reloadNativeEditor,nativeEditorLayer,isNativeEditorHost,syncNativeEditorBackgrounds} from '../../src/main/editor-host';
import {EDITOR_CHANNEL,EDITOR_URL} from '../../src/editor-host-wire';
import {wireError} from '../../src/main-v3/adapter-types';
import {editorBridge} from '../../src/preload/editor-bridge';
import {fake,foreign} from '../helpers/typed-fakes';
import {markMockContentsDead} from '../helpers/typed-fakes-a';
vi.mock('electron',async()=>{
 const {EventEmitter}=await import('node:events');
 class Contents extends EventEmitter {id=2;mainFrame:any={url:EDITOR_URL,parent:null};dead=false;send=vi.fn();focus=vi.fn();isFocused=vi.fn(()=>false);copy=vi.fn();cut=vi.fn();paste=vi.fn();pasteAndMatchStyle=vi.fn();selectAll=vi.fn();undo=vi.fn();redo=vi.fn();copyImageAt=vi.fn();capturePage=vi.fn(async()=>({isEmpty:()=>false,toDataURL:()=> 'data:image/png;base64,AA=='}));loadURL=vi.fn(async()=>{});
  // Electron's cache-bypassing reload returns void; completion arrives through load events.
  reloadIgnoringCache=vi.fn(()=>{queueMicrotask(()=>{
   this.emit('did-start-navigation',{isMainFrame:true});
   this.mainFrame={url:EDITOR_URL,parent:null};
   this.emit('did-finish-load');
  });});
  setWindowOpenHandler=vi.fn();isDestroyed(){return this.dead;}close(){this.dead=true;this.emit('destroyed');}}
 class View {webContents=new Contents();setBounds=vi.fn();setVisible=vi.fn();setBackgroundColor=vi.fn();constructor(readonly options:unknown){}}
 return{ipcMain:Object.assign(new EventEmitter(),{handle:vi.fn()}),WebContentsView:View,Menu:{buildFromTemplate:vi.fn(()=>({popup:vi.fn()}))},clipboard:{writeText:vi.fn()}};
});
const disposers:(()=>void)[]=[];afterEach(()=>{for(const dispose of disposers.splice(0))dispose();vi.mocked(Menu.buildFromTemplate).mockClear();vi.mocked(clipboard.writeText).mockClear();});
type OwnerWindow=Parameters<typeof prepareNativeEditorHost>[0];
type EditorContents=Parameters<typeof reloadNativeEditor>[0];
type EditorFrame=NonNullable<Parameters<typeof nativeEditorNavigation>[1]['frame']>;
type ClickArgs=Parameters<NonNullable<MenuItemConstructorOptions['click']>>;
const asOwner=(value:object)=>foreign<OwnerWindow>(value);
const asContents=(value:object)=>foreign<EditorContents>(value);
const asFrame=(value:object)=>foreign<EditorFrame>(value);
/** The options the mocked WebContentsView was built with (the mock keeps its constructor argument). */
const viewOptions=(view:object)=>foreign<{webPreferences:Record<string,unknown>}>(Reflect.get(view,'options'));
const clickArgs:ClickArgs=[foreign<MenuItem>({}),undefined,foreign<ClickArgs[2]>({})];
function fixture(ownerReady:Promise<void>=Promise.resolve(),options:Parameters<typeof prepareNativeEditorHost>[4]={}){
 const contents=Object.assign(new EventEmitter(),{id:1,mainFrame:{url:'app://botling/index.html',parent:null},isDestroyed:()=>false,send:vi.fn(),focus:vi.fn(),isFocused:vi.fn(()=>false),getZoomFactor:():number=>1});
 const owner=Object.assign(new EventEmitter(),{webContents:contents,isVisible:():boolean=>false,isFocused:():boolean=>false,isDestroyed:():boolean=>false,getContentBounds:()=>({x:0,y:0,width:1120,height:820}),contentView:{children:[] as unknown[],addChildView:vi.fn(),removeChildView:vi.fn()},focus:vi.fn(),show:vi.fn()});
 const result=prepareNativeEditorHost(asOwner(owner),'/Volumes/My-SSD/synthetic/desktop',ownerReady,undefined,options);disposers.push(result.dispose);return{owner,...result};
}
it('creates only a sandboxed separate native root with narrow preload, no focus/reveal, and rejects navigation escapes',async()=>{
 const f=fixture(),contents=f.view.webContents,root=contents.mainFrame;
 expect(viewOptions(f.view).webPreferences).toMatchObject({preload:'/Volumes/My-SSD/synthetic/desktop/out/preload/editor-host.cjs',sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,nodeIntegrationInWorker:false,webSecurity:true,additionalArguments:['--botling-editor-host=1']});
 expect(nativeEditorNavigation(contents,{isMainFrame:true,url:EDITOR_URL})).toBe(true);await f.ready;
 expect(f.owner.show).not.toHaveBeenCalled();expect(f.owner.focus).not.toHaveBeenCalled();expect(nativeEditorNavigation(contents,{isMainFrame:true,url:EDITOR_URL})).toBe(false);
 for(const leaf of ['plotly.html','block.html']){
 const plotly='botling-chat://chat/'+leaf,child=asFrame({parent:root,url:plotly});
 expect(nativeEditorNavigation(contents,{isMainFrame:false,url:plotly,frame:child,initiator:root})).toBe(true);
 expect(nativeEditorNavigation(contents,{isMainFrame:false,url:plotly,frame:child,initiator:child})).toBe(false);
 expect(nativeEditorNavigation(contents,{isMainFrame:false,url:plotly,frame:asFrame({parent:child}),initiator:root})).toBe(false);
 }
 expect(nativeEditorNavigation(contents,{isMainFrame:false,url:'botling-card://page/synthetic',frame:asFrame({parent:root}),initiator:root})).toBe(true);
 expect(nativeEditorNavigation(contents,{isMainFrame:false,url:'botling-card://preview/synthetic',frame:asFrame({parent:{parent:root,url:'botling-card://page/synthetic'}})})).toBe(true);
 for(const url of ['app://botling/index.html','https://example.invalid','file:///synthetic','botling-chat://chat/chat.html','botling-card://card/synthetic'])expect(nativeEditorNavigation(contents,{isMainFrame:false,url,frame:asFrame({parent:root}),initiator:root})).toBe(false);
});
it('main relay and layout authenticate the exact shell/editor roots; plugin messages cannot move or privilege the view',async()=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents,bounds={x:200,y:60,width:600,height:600},layout=vi.mocked(f.view.setBounds);layout.mockClear();
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:contents,senderFrame:contents.mainFrame},{stamp,bounds});expect(layout).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds});expect(layout).toHaveBeenCalledExactlyOnceWith(bounds);
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds:{x:0,y:0,width:5000,height:5000}});expect(layout).toHaveBeenCalledTimes(1);
 f.owner.webContents.send.mockClear();ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'request',id:1,cmd:{type:'updates.restart'}}});expect(f.owner.webContents.send).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'stop'}});expect(f.owner.webContents.send).toHaveBeenCalledExactlyOnceWith(EDITOR_CHANNEL.shell,{stamp,message:{botling:'stop'}});
});
it('shell document reload rotates authentication while retaining the native editor view and load',async()=>{
 const f=fixture(),first=await f.ready,contents=f.view.webContents;
 f.owner.isVisible=()=>true;
 vi.mocked(contents.isFocused).mockReturnValue(true);
 f.owner.webContents.emit('did-start-navigation',{isMainFrame:true});f.owner.webContents.mainFrame={url:'app://botling/index.html',parent:null};f.owner.webContents.emit('did-finish-load');
 expect(f.owner.webContents.focus).toHaveBeenCalledTimes(1);
 const bound=f.owner.webContents.send.mock.calls.filter(c=>c[0]===EDITOR_CHANNEL.bound).at(-1)![1];expect(bound.surfaceId).toBe(first.surfaceId);expect(bound.documentGeneration).not.toBe(first.documentGeneration);expect(f.owner.contentView.addChildView).toHaveBeenCalledTimes(1);expect(contents.loadURL).toHaveBeenCalledTimes(1);
 f.owner.webContents.send.mockClear();ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp:first,message:{botling:'stop'}});expect(f.owner.webContents.send).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp:bound,message:{botling:'stop'}});expect(f.owner.webContents.send).toHaveBeenCalledExactlyOnceWith(EDITOR_CHANNEL.shell,{stamp:bound,message:{botling:'stop'}});
 f.dispose();expect(f.owner.webContents.send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.unbound,bound);expect(f.owner.contentView.removeChildView).toHaveBeenCalledTimes(1);expect(contents.isDestroyed()).toBe(true);expect(nativeEditorNavigation(contents,{isMainFrame:true,url:EDITOR_URL})).toBeNull();
});

it('keeps the opening window hidden until both the native editor state and its layout are ready', async () => {
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents;
 const order:string[]=[];
 contents.focus=vi.fn(()=>{order.push('editor.focus');});
 f.owner.show.mockImplementation(()=>order.push('window.show'));
 const reveal=f.revealWhenReady(false);
 await Promise.resolve();
 expect(order).toEqual([]);
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'hostObservation',chatId:'main',revision:1,intentEpoch:0}});
 await Promise.resolve();
 expect(order).toEqual([]);
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds:{x:200,y:60,width:600,height:600}});
 await reveal;
 expect(order).toEqual(['editor.focus','window.show','editor.focus']);
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'hostObservation',chatId:'main',revision:2,intentEpoch:0}});
 expect(order).toHaveLength(3);
});


it.each(['untouched','used','background'])('shows once the shell has painted and gives the chat the keyboard later only in an %s window',async mode=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents,shell=f.owner.webContents;
 f.owner.isFocused=()=>mode!=='background';
 await f.revealWhenReady(false,Promise.resolve());
 expect(f.owner.show).toHaveBeenCalledTimes(1);expect(contents.focus).not.toHaveBeenCalled();
 if(mode==='used')shell.emit('input-event',{},{type:'mouseDown'});
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'hostObservation',chatId:'main',revision:1,intentEpoch:0}});
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:shell,senderFrame:shell.mainFrame},{stamp,bounds:{x:200,y:60,width:600,height:600}});
 await new Promise(resolve=>setImmediate(resolve));
 expect(contents.focus).toHaveBeenCalledTimes(mode==='untouched'?1:0);
 expect(shell.listenerCount('input-event')).toBe(0);
});


it.each(['hidden','closed'])('never reveals or focuses an opening owner that is %s',async mode=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents;
 const reveal=f.revealWhenReady(mode==='hidden');
 if(mode==='closed'){f.owner.isDestroyed=()=>true;f.dispose();}
 else{
  ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds:{x:200,y:60,width:600,height:600}});
  ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'hostObservation',chatId:'main',revision:1,intentEpoch:0}});
 }
 await reveal;
 expect(f.owner.show).not.toHaveBeenCalled();expect(contents.focus).not.toHaveBeenCalled();
});

it('does not accept forged readiness; hiding moves native focus to the shell without recreating the editor',async()=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents;
 const reveal=f.revealWhenReady(false);
 const shellEvent={sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame};
 ipcMain.emit(EDITOR_CHANNEL.layout,shellEvent,{stamp,bounds:{x:200,y:60,width:600,height:600}});
 ipcMain.emit(EDITOR_CHANNEL.up,shellEvent,{stamp,message:{botling:'hostObservation',chatId:'main',revision:1,intentEpoch:0}});
 await Promise.resolve();expect(f.owner.show).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'hostObservation',chatId:'main',revision:1,intentEpoch:0}});
 await reveal;
 f.owner.isVisible=()=>true;
 vi.mocked(contents.isFocused).mockReturnValue(true);
 ipcMain.emit(EDITOR_CHANNEL.layout,shellEvent,{stamp,bounds:null});
 expect(f.owner.webContents.focus).toHaveBeenCalledTimes(1);
 expect(f.view.setBounds).toHaveBeenLastCalledWith({x:0,y:0,width:0,height:0});
 ipcMain.emit(EDITOR_CHANNEL.down,shellEvent,{stamp,message:{botling:'focus'}});
 expect(contents.focus).toHaveBeenCalledTimes(2); // Hidden view refuses explicit focus too.
 expect(contents.loadURL).toHaveBeenCalledTimes(1);
 f.owner.isVisible=()=>true;
 ipcMain.emit(EDITOR_CHANNEL.layout,shellEvent,{stamp,bounds:{x:200,y:60,width:600,height:600}});
 ipcMain.emit(EDITOR_CHANNEL.down,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'focus'}});
 expect(contents.focus).toHaveBeenCalledTimes(2);
 ipcMain.emit(EDITOR_CHANNEL.down,shellEvent,{stamp,message:{botling:'focus'}});
 expect(contents.focus).toHaveBeenCalledTimes(3);
 expect(contents.send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.down,{stamp,message:{botling:'focus'}});
});


it.each(['snapshot','boot','disposed'])('reveals a usable shell within 3s when %s prevents native readiness',async mode=>{
 vi.useFakeTimers();
 try{
  const f=fixture(mode==='boot'?new Promise(()=>{}):Promise.resolve());
  const shown=f.revealWhenReady(false);
  if(mode==='disposed')f.dispose();
  await vi.advanceTimersByTimeAsync(3000);
  expect(f.owner.show).toHaveBeenCalledTimes(1);
  expect(await shown).toBe(true);
  expect(f.view.webContents.focus).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});


it('keeps chat pixels underneath any registered overlay and rejects late or forged decoded-snapshot ACKs',async()=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents;
 const event={sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame};
 const bounds={x:200,y:60,width:600,height:600};
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds});
 const visibility=vi.mocked(f.view.setVisible);visibility.mockClear();
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds,occluded:true});
 await Promise.resolve();
 expect(contents.capturePage).toHaveBeenCalledWith(undefined,{stayHidden:true,stayAwake:false});
 expect(visibility).not.toHaveBeenCalled();
 const captured=f.owner.webContents.send.mock.calls.filter(c=>c[0]===EDITOR_CHANNEL.snapshot).at(-1)![1];
 expect(captured.image).toBe('data:image/png;base64,AA==');
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:contents,senderFrame:contents.mainFrame},{stamp,snapshotReady:captured.revision});
 expect(visibility).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,snapshotReady:captured.revision});
 expect(visibility).toHaveBeenLastCalledWith(false);
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds});
 expect(visibility).toHaveBeenLastCalledWith(true);
 const calls=visibility.mock.calls.length;
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,snapshotReady:captured.revision});
 expect(visibility).toHaveBeenCalledTimes(calls);
 expect(contents.loadURL).toHaveBeenCalledTimes(1);
});

function snapshotFixture(){
 const pending=fixture();
 return pending.ready.then(stamp=>{
  const contents=pending.view.webContents;
  const event={sender:pending.owner.webContents,senderFrame:pending.owner.webContents.mainFrame};
  const bounds={x:200,y:60,width:600,height:600};
  const layout=(extra:object={})=>ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds,occluded:true,...extra});
  const observe=(revision:number)=>ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp,message:{botling:'hostObservation',chatId:'main',intentEpoch:0,revision}});
  return{...pending,stamp,event,bounds,layout,observe,capture:vi.mocked(contents.capturePage),
   snapshots:()=>pending.owner.webContents.send.mock.calls.filter(c=>c[0]===EDITOR_CHANNEL.snapshot&&c[1].image)};
 });
}

it('captures a static covered chat only once, ignoring duplicate layout and unauthenticated invalidations',async()=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();f.layout();await vi.advanceTimersByTimeAsync(10_000);
  expect(f.capture).toHaveBeenCalledTimes(1);
  f.layout();
  ipcMain.emit(EDITOR_CHANNEL.up,f.event,{stamp:f.stamp,message:{botling:'hostObservation',chatId:'main',intentEpoch:0,revision:2}});
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.capture).toHaveBeenCalledTimes(1);expect(f.snapshots()).toHaveLength(1);
 }finally{vi.useRealTimers();}
});

it('coalesces applied chat state and changed layout at most once per second, including rapid covers',async()=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();f.layout();await vi.advanceTimersByTimeAsync(100);
  for(let revision=1;revision<=20;revision++)f.observe(revision);
  const changed={...f.bounds,width:590};f.layout({bounds:changed});
  await vi.advanceTimersByTimeAsync(899);expect(f.capture).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);expect(f.capture).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100);f.layout({bounds:changed,occluded:false});f.layout({bounds:changed});
  await vi.advanceTimersByTimeAsync(899);expect(f.capture).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);expect(f.capture).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(5000);expect(f.capture).toHaveBeenCalledTimes(3);
  f.layout({bounds:{...changed,x:210}});await vi.advanceTimersByTimeAsync(0);
  expect(f.capture).toHaveBeenCalledTimes(4);
 }finally{vi.useRealTimers();}
});

it('never overlaps captures and drops stale in-flight pixels before capturing the latest state',async()=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();let finish!:(image:any)=>void;
  f.capture.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  f.layout();f.observe(1);f.layout({bounds:{...f.bounds,width:590}});
  f.layout({occluded:false});f.layout(); // A fresh cover must not accept the old capture.
  await vi.advanceTimersByTimeAsync(1500);expect(f.capture).toHaveBeenCalledTimes(1);
  finish({isEmpty:()=>false,toDataURL:()=> 'data:image/png;base64,stale'});
  await vi.advanceTimersByTimeAsync(0);
  expect(f.capture).toHaveBeenCalledTimes(2);
  expect(f.snapshots().map(c=>c[1].image)).toEqual(['data:image/png;base64,AA==']);
  await vi.advanceTimersByTimeAsync(5000);expect(f.capture).toHaveBeenCalledTimes(2);
 }finally{vi.useRealTimers();}
});

it.each(['restore','reload','dispose'])('cancels deferred snapshot work on %s',async mode=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();f.layout();await vi.advanceTimersByTimeAsync(100);f.observe(1);
  if(mode==='restore')f.layout({occluded:false});
  if(mode==='reload')f.owner.webContents.emit('did-start-navigation',{isMainFrame:true});
  if(mode==='dispose')f.dispose();
  await vi.advanceTimersByTimeAsync(3000);
  expect(f.capture).toHaveBeenCalledTimes(1);expect(f.snapshots()).toHaveLength(1);
 }finally{vi.useRealTimers();}
});

it('does not poll after capture failure, and retries only on a later state change',async()=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();f.capture.mockRejectedValueOnce(new Error('capture unavailable'));
  f.layout();await vi.advanceTimersByTimeAsync(5000);
  expect(f.capture).toHaveBeenCalledTimes(1);expect(f.snapshots()).toHaveLength(0);
  f.observe(1);await vi.advanceTimersByTimeAsync(0);
  expect(f.capture).toHaveBeenCalledTimes(2);expect(f.snapshots()).toHaveLength(1);
 }finally{vi.useRealTimers();}
});


it('shows captured pixels during continuous state updates while scheduling the next bounded refresh',async()=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();let finish!:(image:any)=>void;
  f.capture.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  f.layout();
  for(let revision=1;revision<=5;revision++){await vi.advanceTimersByTimeAsync(100);f.observe(revision);}
  finish({isEmpty:()=>false,toDataURL:()=> 'data:image/png;base64,stream'});
  await vi.advanceTimersByTimeAsync(0);
  const captured=f.snapshots()[0][1];
  expect(captured.image).toBe('data:image/png;base64,stream');
  f.observe(6);
  ipcMain.emit(EDITOR_CHANNEL.layout,f.event,{stamp:f.stamp,snapshotReady:captured.revision});
  expect(f.view.setVisible).toHaveBeenLastCalledWith(false);
  await vi.advanceTimersByTimeAsync(499);expect(f.capture).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);expect(f.capture).toHaveBeenCalledTimes(2);
 }finally{vi.useRealTimers();}
});
it('disposes without touching a destroyed owner window when it closes',async()=>{
 const f=fixture(),stamp=await f.ready,ownerContents=f.owner.webContents;
 f.owner.isDestroyed=()=>true;Object.defineProperty(f.owner,'webContents',{get(){throw new TypeError('Object has been destroyed');}});
 expect(()=>f.owner.emit('closed')).not.toThrow();expect(ownerContents.send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.unbound,stamp);expect(ownerContents.listenerCount('did-start-navigation')).toBe(0);expect(f.view.webContents.isDestroyed()).toBe(true);
});
it('scales layout from a zoomed-out shell into window coordinates',async()=>{
 const f=fixture(),stamp=await f.ready,layout=vi.mocked(f.view.setBounds);layout.mockClear();
 f.owner.webContents.getZoomFactor=()=>1450/1740;f.owner.getContentBounds=()=>({x:10,y:37,width:1450,height:909});
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds:{x:248,y:85,width:1436,height:1005}});
 expect(layout).toHaveBeenCalledExactlyOnceWith({x:207,y:71,width:1197,height:838});
 expect(editorBounds({x:0,y:0,width:1740,height:1091},{width:1450,height:909},1450/1740)).toEqual({x:0,y:0,width:1450,height:909});
 expect(editorBounds({x:0,y:0,width:1740,height:1091},{width:1450,height:909})).toBeNull();
});

it('reloads only the chat page: same view and layout, fresh authenticated document, old stamp refused',async()=>{
 const f=fixture(),first=await f.ready,contents=f.view.webContents,oldFrame=contents.mainFrame;
 const shellEvent={sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},bounds={x:200,y:60,width:600,height:600};
 ipcMain.emit(EDITOR_CHANNEL.layout,shellEvent,{stamp:first,bounds});
 const setBounds=vi.mocked(f.view.setBounds);setBounds.mockClear();f.owner.webContents.send.mockClear();
 const reloading=reloadNativeEditor(asContents(f.owner.webContents));
 // The shell learns at once that the old document is gone, so it stops posting to it.
 expect(f.owner.webContents.send).toHaveBeenCalledWith(EDITOR_CHANNEL.unbound,first);
 // The reload's own navigation is allowed and does not dispose the view.
 expect(nativeEditorNavigation(contents,{isMainFrame:true,url:EDITOR_URL})).toBe(true);
 expect(nativeEditorNavigation(contents,{isMainFrame:true,url:'https://example.invalid'})).toBe(false);
 expect(await reloading).toBe(true);
 expect(contents.reloadIgnoringCache).toHaveBeenCalledExactlyOnceWith();
 expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(EDITOR_URL);
 expect(contents.mainFrame).not.toBe(oldFrame);
 expect(contents.isDestroyed()).toBe(false);expect(f.owner.contentView.removeChildView).not.toHaveBeenCalled();expect(f.owner.contentView.addChildView).toHaveBeenCalledTimes(1);
 expect(setBounds).not.toHaveBeenCalledWith({x:0,y:0,width:0,height:0});
 const bound=f.owner.webContents.send.mock.calls.filter(c=>c[0]===EDITOR_CHANNEL.bound).at(-1)![1];
 expect(bound.surfaceId).toBe(first.surfaceId);expect(bound.documentGeneration).not.toBe(first.documentGeneration);
 expect(contents.send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.bound,bound);
 f.owner.webContents.send.mockClear();
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp:first,message:{botling:'stop'}});expect(f.owner.webContents.send).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:oldFrame},{stamp:bound,message:{botling:'stop'}});expect(f.owner.webContents.send).not.toHaveBeenCalled();
 ipcMain.emit(EDITOR_CHANNEL.up,{sender:contents,senderFrame:contents.mainFrame},{stamp:bound,message:{botling:'stop'}});expect(f.owner.webContents.send).toHaveBeenCalledExactlyOnceWith(EDITOR_CHANNEL.shell,{stamp:bound,message:{botling:'stop'}});
 // After the reload, an unrequested navigation still disposes the editor as before.
 expect(nativeEditorNavigation(contents,{isMainFrame:true,url:EDITOR_URL})).toBe(false);
});

it('a chat page reload of an unknown, closed or mid-reload owner is refused or shared, never a second view',async()=>{
 const stranger=asContents(new EventEmitter());expect(await reloadNativeEditor(stranger)).toBe(false);
 const f=fixture();await f.ready;
 const one=reloadNativeEditor(asContents(f.owner.webContents)),two=reloadNativeEditor(asContents(f.owner.webContents));
 expect(two).toBe(one);
 expect(await one).toBe(true);expect(await two).toBe(true);
 expect(f.view.webContents.reloadIgnoringCache).toHaveBeenCalledExactlyOnceWith();
 expect(f.view.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(EDITOR_URL);
 expect(f.owner.contentView.addChildView).toHaveBeenCalledTimes(1);
 f.dispose();expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(false);
 expect(f.view.webContents.reloadIgnoringCache).toHaveBeenCalledTimes(1);
 expect(f.owner.contentView.addChildView).toHaveBeenCalledTimes(1);
});

it('a failed chat page load disposes the editor instead of leaving a dead view bound',async()=>{
 const f=fixture();await f.ready;const contents=f.view.webContents;
 vi.mocked(contents.reloadIgnoringCache).mockImplementationOnce(()=>{queueMicrotask(()=>contents.emit('did-fail-load',{},-6,'ERR_FILE_NOT_FOUND',EDITOR_URL,true));});
 expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(false);
 expect(contents.isDestroyed()).toBe(true);expect(f.owner.contentView.removeChildView).toHaveBeenCalledTimes(1);
});

it('loads the editor preload from a chosen developer preload directory',async()=>{
 const contents=Object.assign(new EventEmitter(),{id:1,mainFrame:{url:'app://botling/index.html',parent:null},isDestroyed:()=>false,send:vi.fn(),focus:vi.fn(),getZoomFactor:():number=>1});
 const owner=Object.assign(new EventEmitter(),{webContents:contents,isVisible:()=>false,isFocused:()=>false,isDestroyed:()=>false,getContentBounds:()=>({x:0,y:0,width:1120,height:820}),contentView:{addChildView:vi.fn(),removeChildView:vi.fn()},focus:vi.fn(),show:vi.fn()});
 const result=prepareNativeEditorHost(asOwner(owner),'/Volumes/My-SSD/synthetic/desktop',Promise.resolve(),'/Volumes/My-SSD/synthetic/dev-preload');disposers.push(result.dispose);
 expect(viewOptions(result.view).webPreferences.preload).toBe(join('/Volumes/My-SSD/synthetic/dev-preload','editor-host.cjs'));
 await result.ready;
});
it('offers the chat view to a window picture only while it is laid out and uncovered',async()=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents,owner=f.owner.webContents,event={sender:owner,senderFrame:owner.mainFrame},bounds={x:248,y:86,width:600,height:600};
 expect(nativeEditorLayer(asContents(owner))).toBeNull();
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds});
 const layer=nativeEditorLayer(asContents(owner))!;expect(layer.bounds).toEqual(bounds);
 await layer.capture();expect(contents.capturePage).toHaveBeenLastCalledWith(undefined,{stayHidden:true,stayAwake:false});
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds,occluded:true});expect(nativeEditorLayer(asContents(owner))).toBeNull();
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds});expect(nativeEditorLayer(asContents(owner))).not.toBeNull();
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds:null});expect(nativeEditorLayer(asContents(owner))).toBeNull();
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp,bounds});f.dispose();expect(nativeEditorLayer(asContents(owner))).toBeNull();
});

it('reveals Quick settings immediately despite a pending capture and restores chat on close',async()=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();let finish!:(image:any)=>void;
  f.layout({occluded:false});
  f.capture.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const visibility=vi.mocked(f.view.setVisible);visibility.mockClear();
  const started=Date.now();
  f.layout({revealImmediately:true});
  expect(visibility).toHaveBeenLastCalledWith(false);
  expect(Date.now()-started).toBe(0);
  await vi.advanceTimersByTimeAsync(500);
  f.layout({occluded:false});
  expect(visibility).toHaveBeenLastCalledWith(true);
  finish({isEmpty:()=>false,toDataURL:()=> 'data:image/png;base64,AA=='});
  await vi.advanceTimersByTimeAsync(0);
  expect(f.snapshots()).toHaveLength(0);
  visibility.mockClear();
  f.layout({revealImmediately:true});
  expect(visibility).toHaveBeenLastCalledWith(false);
  expect(f.capture).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.capture).toHaveBeenCalledTimes(2);
  expect(f.snapshots()).toHaveLength(1);
 }finally{vi.useRealTimers();}
});

it.each([false,true])('measures cover handoff with a 500ms capture and 50ms decode (immediate=%s)',async revealImmediately=>{
 vi.useFakeTimers();
 try{
  const f=await snapshotFixture();
  f.layout({occluded:false});
  // CS-08: fixed delay kept — not a wait: a simulated 500 ms capture latency under fake timers, advanced explicitly below.
  f.capture.mockImplementation(()=>new Promise(resolve=>setTimeout(()=>resolve(fake<NativeImage>({isEmpty:()=>false,toDataURL:()=> 'data:image/png;base64,AA=='})),500)));
  const started=Date.now();let revealedAt:number|undefined;
  vi.mocked(f.view.setVisible).mockImplementation(visible=>{if(!visible&&revealedAt===undefined)revealedAt=Date.now()-started;});
  f.layout({revealImmediately});
  await vi.advanceTimersByTimeAsync(500);
  const captured=f.snapshots()[0][1];
  await vi.advanceTimersByTimeAsync(50);
  ipcMain.emit(EDITOR_CHANNEL.layout,f.event,{stamp:f.stamp,snapshotReady:captured.revision});
  expect(revealedAt).toBe(revealImmediately?0:550);
 }finally{vi.useRealTimers();}
});

it('keeps Quick settings revealed after capture failure and rejects forged immediate reveal',async()=>{
 const f=await snapshotFixture();f.layout({occluded:false});
 const visibility=vi.mocked(f.view.setVisible);visibility.mockClear();
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.view.webContents,senderFrame:f.view.webContents.mainFrame},{stamp:f.stamp,bounds:f.bounds,occluded:true,revealImmediately:true});
 expect(visibility).not.toHaveBeenCalled();
 f.capture.mockRejectedValueOnce(new Error('capture unavailable'));
 f.owner.isVisible=()=>true;f.owner.isFocused=()=>true;
 vi.mocked(f.view.webContents.isFocused).mockReturnValue(true);
 f.layout({revealImmediately:true});await Promise.resolve();
 expect(visibility).toHaveBeenLastCalledWith(false);
 expect(f.owner.webContents.focus).toHaveBeenCalledOnce();
 expect(f.snapshots()).toHaveLength(0);
 f.layout({occluded:false});
 expect(visibility).toHaveBeenLastCalledWith(true);
});

// AppKit moves first responder to the window when the focused view hides, so neither page gets keys (Esc on a dialog
// opened from the chat was lost): the shell is handed the keyboard as the cover starts, while the chat still has it.
it.each([false,true])('a cover hands the keyboard from the focused chat to the shell before the chat hides (immediate=%s)',async revealImmediately=>{
 const f=await snapshotFixture();f.layout({occluded:false});
 const contents=f.view.webContents,shellFocus=vi.mocked(f.owner.webContents.focus);
 let chatFocused=true;const order:string[]=[];
 vi.mocked(contents.isFocused).mockImplementation(()=>chatFocused);
 f.owner.isVisible=()=>true;f.owner.isFocused=()=>true;
 vi.mocked(f.view.setVisible).mockImplementation(visible=>{order.push(`visible:${visible}`);if(!visible)chatFocused=false;});
 shellFocus.mockImplementation(()=>{order.push('shell');chatFocused=false;vi.mocked(f.owner.webContents.isFocused).mockReturnValue(true);});
 vi.mocked(contents.focus).mockImplementation(()=>{order.push('chat');chatFocused=true;});
 f.layout({revealImmediately});
 // Before any decoded snapshot: an Esc pressed right after the overlay opens reaches the shell.
 expect(order).toEqual(revealImmediately?['shell','visible:false']:['shell']);
 f.layout({revealImmediately,bounds:{...f.bounds,width:590}});
 expect(shellFocus).toHaveBeenCalledOnce();
 order.length=0;
 f.layout({occluded:false});
 expect(order).toEqual(['visible:true','chat']);
});

it.each([false,true])('a cover leaves the keyboard alone when the window is not focused or the chat does not have it (immediate=%s)',async revealImmediately=>{
 const f=await snapshotFixture();f.layout({occluded:false});
 const isFocused=vi.mocked(f.view.webContents.isFocused),shellFocus=vi.mocked(f.owner.webContents.focus);
 f.owner.isVisible=()=>true;
 // Another app is in front: focusing the shell would bring this window forward.
 isFocused.mockReturnValue(true);f.owner.isFocused=()=>false;
 f.layout({revealImmediately});f.layout({occluded:false});
 // A field of the shell or a web page beside the chat has the keyboard.
 isFocused.mockReturnValue(false);f.owner.isFocused=()=>true;
 f.layout({revealImmediately});
 expect(shellFocus).not.toHaveBeenCalled();
});

it('a cover by hover alone leaves the keyboard in the chat until its snapshot hides it, and a dialog over it then gets the keyboard',async()=>{
 const f=await snapshotFixture();f.layout({occluded:false});
 const shellFocus=vi.mocked(f.owner.webContents.focus),shellHasKeys=vi.mocked(f.owner.webContents.isFocused);
 let chatFocused=true;
 vi.mocked(f.view.webContents.isFocused).mockImplementation(()=>chatFocused);
 f.owner.isVisible=()=>true;f.owner.isFocused=()=>true;
 // As AppKit does: a hidden view loses first responder to the window, so neither page has the keys.
 vi.mocked(f.view.setVisible).mockImplementation(visible=>{if(!visible)chatFocused=false;});
 f.layout({hoverOnly:true});f.layout({hoverOnly:true,bounds:{...f.bounds,width:590}});
 expect(shellFocus).not.toHaveBeenCalled();expect(chatFocused).toBe(true);
 await turn();
 ipcMain.emit(EDITOR_CHANNEL.layout,f.event,{stamp:f.stamp,snapshotReady:f.snapshots().at(-1)![1].revision});
 expect(chatFocused).toBe(false);expect(shellFocus).not.toHaveBeenCalled();
 // A dialog opens over the hover overlay.
 shellFocus.mockImplementation(()=>{shellHasKeys.mockReturnValue(true);});
 f.layout();
 expect(shellFocus).toHaveBeenCalledOnce();
 f.layout({bounds:{...f.bounds,width:580}});
 expect(shellFocus).toHaveBeenCalledOnce();
});

it.each(['a web page beside the chat has the keyboard','the window is not focused','the chat never had it'])('a dialog over a hover cover takes nothing when %s',async why=>{
 const f=await snapshotFixture();f.layout({occluded:false});
 let chatFocused=why!=='the chat never had it';
 vi.mocked(f.view.webContents.isFocused).mockImplementation(()=>chatFocused);
 f.owner.isVisible=()=>true;f.owner.isFocused=()=>true;
 f.layout({hoverOnly:true});chatFocused=false;
 if(why==='the window is not focused')f.owner.isFocused=()=>false;
 if(why==='a web page beside the chat has the keyboard')f.owner.contentView.children.push({webContents:{isFocused:()=>true}});
 f.layout();
 expect(f.owner.webContents.focus).not.toHaveBeenCalled();
});

it('a dropped file reaches the core only from the bound editor root, by an absolute path',async()=>{
 const onDroppedFile=vi.fn(async()=>true),f=fixture(Promise.resolve(),{onDroppedFile}),stamp=await f.ready,contents=f.view.webContents;
 const handle=foreign<(event:object,payload:object)=>Promise<unknown>>(vi.mocked(ipcMain.handle).mock.calls.find(call=>call[0]===EDITOR_CHANNEL.drop)![1]);
 const editor={sender:contents,senderFrame:contents.mainFrame},shell={sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame};
 expect(await handle(editor,{stamp,botID:'MAIN',path:'/Users/u/Desktop/a.png'})).toBe(true);
 expect(onDroppedFile).toHaveBeenCalledExactlyOnceWith('MAIN','/Users/u/Desktop/a.png');
 expect(await handle(shell,{stamp,botID:'MAIN',path:'/a'})).toBe(false);
 expect(await handle({sender:contents,senderFrame:{url:'botling-card://page/x'}},{stamp,botID:'MAIN',path:'/a'})).toBe(false);
 expect(await handle(editor,{stamp:{...stamp,documentGeneration:'old'},botID:'MAIN',path:'/a'})).toBe(false);
 expect(await handle(editor,{stamp,botID:'MAIN',path:'relative.png'})).toBe(false);
 expect(await handle(editor,{stamp,botID:'MAIN',path:'/a',extra:1})).toBe(false);
 expect(onDroppedFile).toHaveBeenCalledTimes(1);
});

// The main chat is this native view, not the app page's iframe: a video's fullscreen button there asks
// from the view's own contents (botling-chat://chat), which the session must count as the app's own, and
// the view, laid out over the chat column only, fills the window while the video is fullscreen.
it('the native chat view counts as the app\'s own and fills the window while a video is fullscreen',async()=>{
 const f=fixture(),stamp=await f.ready,contents=f.view.webContents,setBounds=vi.mocked(f.view.setBounds);
 expect(isNativeEditorHost(contents)).toBe(true);expect(isNativeEditorHost(asContents(f.owner.webContents))).toBe(false);
 const bounds={x:200,y:60,width:600,height:600},full={x:0,y:0,width:1120,height:820};
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds});
 contents.emit('enter-html-full-screen');expect(setBounds).toHaveBeenLastCalledWith(full);
 ipcMain.emit(EDITOR_CHANNEL.layout,{sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame},{stamp,bounds:{...bounds,width:500}});
 expect(setBounds).toHaveBeenLastCalledWith(full);
 f.owner.getContentBounds=()=>({x:0,y:0,width:1512,height:982});f.owner.emit('resize');expect(setBounds).toHaveBeenLastCalledWith({x:0,y:0,width:1512,height:982});
 contents.emit('leave-html-full-screen');expect(setBounds).toHaveBeenLastCalledWith({...bounds,width:500});
 f.dispose();expect(isNativeEditorHost(contents)).toBe(false);
});

// The chat view is a separate native layer over the window: until its page draws (on reveal, after being covered by another window
// or hidden under a shell overlay) it shows its own background, which must be the app's ground of the current look, never white.
it('paints the native chat view with the app ground on creation and again when the look changes, until it is disposed',async()=>{
 let color='#0E0E10';
 const f=fixture(Promise.resolve(),{background:()=>color}),paint=vi.mocked(f.view.setBackgroundColor);
 expect(paint).toHaveBeenCalledExactlyOnceWith('#0E0E10');
 color='#F5F5F7';syncNativeEditorBackgrounds();
 expect(paint).toHaveBeenLastCalledWith('#F5F5F7');expect(paint).toHaveBeenCalledTimes(2);
 f.dispose();color='#0E0E10';syncNativeEditorBackgrounds();
 expect(paint).toHaveBeenCalledTimes(2);
});

it('handles clipboard shortcuts (Cmd+C/X/V/Shift+V) on the chat view and leaves Cmd+A/Z/Shift+Z to CodeMirror',async()=>{
 const f=fixture(Promise.resolve(),{platform:'darwin'});await f.ready;
 const contents=f.view.webContents;
 const press=(key:string,extra:object={})=>{
  const event={preventDefault:vi.fn()};
  contents.emit('before-input-event',event,{type:'keyDown',key,meta:true,control:false,alt:false,shift:false,...extra});
  return event.preventDefault;
 };
 expect(press('c')).toHaveBeenCalledOnce();expect(contents.copy).toHaveBeenCalledOnce();
 expect(press('x')).toHaveBeenCalledOnce();expect(contents.cut).toHaveBeenCalledOnce();
 expect(press('v')).toHaveBeenCalledOnce();expect(contents.paste).toHaveBeenCalledOnce();
 expect(press('V',{shift:true})).toHaveBeenCalledOnce();expect(contents.pasteAndMatchStyle).toHaveBeenCalledOnce();

 // Intentionally not intercepted so CodeMirror 6 keeps its own select-all and undo/redo history.
 expect(press('a')).not.toHaveBeenCalled();expect(contents.selectAll).not.toHaveBeenCalled();
 expect(press('z')).not.toHaveBeenCalled();expect(contents.undo).not.toHaveBeenCalled();
 expect(press('Z',{shift:true})).not.toHaveBeenCalled();expect(contents.redo).not.toHaveBeenCalled();
 // Unrelated or keyUp events are untouched.
 expect(press('c',{meta:false})).not.toHaveBeenCalled();
 expect(press('c',{type:'keyUp'})).not.toHaveBeenCalled();
 expect(contents.copy).toHaveBeenCalledTimes(1);

 // Destroyed contents takes no command and does not prevent default.
 markMockContentsDead(contents);
 expect(press('c')).not.toHaveBeenCalled();
 expect(contents.copy).toHaveBeenCalledTimes(1);

 // Non-macOS uses Ctrl for clipboard and still leaves Ctrl+A/Z/Y/Shift+Z untouched.
 const linux=fixture(Promise.resolve(),{platform:'linux'});await linux.ready;
 const lc=linux.view.webContents;
 const pressLinux=(key:string,extra:object={})=>{
  const event={preventDefault:vi.fn()};
  lc.emit('before-input-event',event,{type:'keyDown',key,meta:false,control:true,alt:false,shift:false,...extra});
  return event.preventDefault;
 };
 expect(pressLinux('c')).toHaveBeenCalledOnce();expect(lc.copy).toHaveBeenCalledOnce();
 expect(pressLinux('a')).not.toHaveBeenCalled();expect(lc.selectAll).not.toHaveBeenCalled();
 expect(pressLinux('z')).not.toHaveBeenCalled();expect(lc.undo).not.toHaveBeenCalled();
 expect(pressLinux('y')).not.toHaveBeenCalled();expect(lc.redo).not.toHaveBeenCalled();
});

it('shows a native context menu on the chat view for selection, editable input, links and images',async()=>{
 const f=fixture(Promise.resolve(),{platform:'darwin'});await f.ready;
 const contents=f.view.webContents;
 const buildMenu=vi.mocked(Menu.buildFromTemplate);
 contents.emit('context-menu',{},{
  x:42,y:84,isEditable:false,selectionText:'selected text',linkURL:'https://example.com/doc',hasImageContents:true,mediaType:'image',
  editFlags:{canUndo:false,canRedo:false,canCut:false,canCopy:true,canPaste:false,canSelectAll:true},
 });
 expect(buildMenu).toHaveBeenCalledTimes(1);
 const template=buildMenu.mock.calls[0][0] as MenuItemConstructorOptions[];
 const popup=(buildMenu.mock.results[0].value as {popup:ReturnType<typeof vi.fn>}).popup;
 expect(popup).toHaveBeenCalledExactlyOnceWith({window:f.owner});
 const byLabel=(label:string)=>template.find(item=>item.label===label);
 expect(byLabel('Copy')).toMatchObject({label:'Copy',enabled:true,accelerator:'Cmd+C',registerAccelerator:false});
 expect(byLabel('Copy Link Address')).toMatchObject({label:'Copy Link Address',enabled:true,registerAccelerator:false});
 expect(byLabel('Copy Image')).toMatchObject({label:'Copy Image',enabled:true,registerAccelerator:false});
 expect(byLabel('Select All')).toMatchObject({label:'Select All',enabled:true,accelerator:'Cmd+A',registerAccelerator:false});
 byLabel('Copy')!.click!(...clickArgs);expect(contents.copy).toHaveBeenCalledOnce();
 byLabel('Select All')!.click!(...clickArgs);expect(contents.selectAll).toHaveBeenCalledOnce();
 byLabel('Copy Link Address')!.click!(...clickArgs);expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('https://example.com/doc');
 byLabel('Copy Image')!.click!(...clickArgs);expect(contents.copyImageAt).toHaveBeenCalledExactlyOnceWith(42,84);

 // Editable composer offers Cut / Copy / Paste / Select All.
 contents.emit('context-menu',{},{
  x:10,y:20,isEditable:true,selectionText:'draft',linkURL:'',hasImageContents:false,mediaType:'none',
  editFlags:{canUndo:true,canRedo:false,canCut:true,canCopy:true,canPaste:true,canSelectAll:true},
 });
 expect(buildMenu).toHaveBeenCalledTimes(2);
 const editTemplate=buildMenu.mock.calls[1][0] as MenuItemConstructorOptions[];
 const editItem=(label:string)=>editTemplate.find(item=>item.label===label);
 expect(editItem('Cut')).toMatchObject({enabled:true,accelerator:'Cmd+X'});
 expect(editItem('Paste')).toMatchObject({enabled:true,accelerator:'Cmd+V'});
 editItem('Cut')!.click!(...clickArgs);expect(contents.cut).toHaveBeenCalledOnce();
 editItem('Paste')!.click!(...clickArgs);expect(contents.paste).toHaveBeenCalledOnce();

 // Destroyed owner or destroyed contents does not pop up a menu.
 f.owner.isDestroyed=()=>true;
 contents.emit('context-menu',{},{x:1,y:1,isEditable:false,selectionText:'x',linkURL:'',hasImageContents:false,mediaType:'none',editFlags:{canUndo:false,canRedo:false,canCut:false,canCopy:true,canPaste:false,canSelectAll:true}});
 expect(buildMenu).toHaveBeenCalledTimes(2);
 f.owner.isDestroyed=()=>false;markMockContentsDead(contents);
 contents.emit('context-menu',{},{x:1,y:1,isEditable:false,selectionText:'x',linkURL:'',hasImageContents:false,mediaType:'none',editFlags:{canUndo:false,canRedo:false,canCut:false,canCopy:true,canPaste:false,canSelectAll:true}});
 expect(buildMenu).toHaveBeenCalledTimes(2);
});

it('restores focus to the chat view after occlusion only when it was focused before and the window is focused',async()=>{
 const f=await snapshotFixture();
 const contents=f.view.webContents;
 const focus=vi.mocked(contents.focus);
 const setVisible=vi.mocked(f.view.setVisible);
 f.layout({occluded:false});
 focus.mockClear();

 // 1. Normal cover (snapshotReady) -> uncover restores focus after setVisible(true).
 let chatFocused=true;
 vi.mocked(contents.isFocused).mockImplementation(()=>chatFocused);
 f.owner.isVisible=()=>true;
 f.owner.isFocused=()=>true;
 const order:string[]=[];
 setVisible.mockImplementation(visible=>{order.push(`visible:${visible}`);if(!visible)chatFocused=false;});
 focus.mockImplementation(()=>{order.push('focus');chatFocused=true;});
 f.layout();
 await Promise.resolve();
 const captured=f.snapshots().at(-1)![1];
 ipcMain.emit(EDITOR_CHANNEL.layout,f.event,{stamp:f.stamp,snapshotReady:captured.revision});
 expect(chatFocused).toBe(false);
 order.length=0;
 f.layout({occluded:false});
 expect(order).toEqual(['visible:true','focus']);
 expect(focus).toHaveBeenCalledTimes(1);
 // A follow-up uncovered layout does not steal focus again.
 f.layout({occluded:false});
 expect(focus).toHaveBeenCalledTimes(1);

 // 2. Immediate cover (revealImmediately) records focus BEFORE setVisible(false) / owner.webContents.focus(),
 //    and repeated occluded:true packets do not clobber wasFocused.
 chatFocused=true;
 focus.mockClear();
 f.layout({revealImmediately:true});
 expect(chatFocused).toBe(false);
 f.layout({bounds:{...f.bounds,width:590},occluded:true});
 f.layout({occluded:false});
 expect(focus).toHaveBeenCalledTimes(1);

 // 3. If chat was NOT focused before cover (e.g. shell search input had focus), uncover does not steal focus.
 chatFocused=false;
 focus.mockClear();
 f.layout({revealImmediately:true});
 f.layout({occluded:false});
 expect(focus).not.toHaveBeenCalled();

 // 4. If the window lost focus while covered, uncover clears wasFocused and does not steal focus.
 chatFocused=true;
 f.owner.isFocused=()=>false;
 focus.mockClear();
 f.layout({revealImmediately:true});
 f.layout({occluded:false});
 expect(focus).not.toHaveBeenCalled();
 f.owner.isFocused=()=>true;
 f.layout({occluded:false});
 expect(focus).not.toHaveBeenCalled();

 // 5. Hiding the view (bounds: null) while occluded clears wasFocused.
 chatFocused=true;
 focus.mockClear();
 f.layout({revealImmediately:true});
 ipcMain.emit(EDITOR_CHANNEL.layout,f.event,{stamp:f.stamp,bounds:null});
 f.layout({occluded:false});
 expect(focus).not.toHaveBeenCalled();
});

/** The chat view the window holds now (the last one added). */
const latestView=(f:ReturnType<typeof fixture>)=>foreign<ReturnType<typeof fixture>['view']>(f.owner.contentView.addChildView.mock.calls.at(-1)![0]);
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const boundStamps=(f:ReturnType<typeof fixture>)=>f.owner.webContents.send.mock.calls.filter(c=>c[0]===EDITOR_CHANNEL.bound).map(c=>c[1]);
const crash=(view:ReturnType<typeof fixture>['view'],reason='crashed')=>{view.webContents.emit('render-process-gone',{},{reason,exitCode:5});};
it('a crashed chat process is replaced by a new bound view in the same window, and logged with its reason',async()=>{
 const note=vi.fn(),f=fixture(Promise.resolve(),{note}),first=await f.ready;f.owner.isVisible=()=>true;
 crash(f.view,'oom');await turn();await turn();
 const next=latestView(f);
 expect(next).not.toBe(f.view);expect(f.view.webContents.isDestroyed()).toBe(true);expect(f.owner.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(f.view);
 expect(boundStamps(f).at(-1)!.surfaceId).not.toBe(first.surfaceId);
 expect(note).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('oom'));
 expect(f.owner.show).not.toHaveBeenCalled();expect(f.owner.focus).not.toHaveBeenCalled();expect(next.webContents.focus).not.toHaveBeenCalled();
 // The new view takes the shell's layout and answers Reload Chat Page.
 const bounds={x:200,y:60,width:600,height:600},shell={sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame};
 ipcMain.emit(EDITOR_CHANNEL.layout,shell,{stamp:boundStamps(f).at(-1),bounds});
 expect(next.setBounds).toHaveBeenLastCalledWith(bounds);
 expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(true);expect(next.webContents.reloadIgnoringCache).toHaveBeenCalledTimes(1);
 f.owner.emit('closed');
});
it.each(['shell reload','Reload Chat Page'])('a chat that keeps crashing stops being replaced until %s',async way=>{
 const note=vi.fn(),f=fixture(Promise.resolve(),{note});await f.ready;const views=()=>f.owner.contentView.addChildView.mock.calls.length;
 for(let i=0;i<4;i++){crash(latestView(f));await turn();await turn();}
 expect(views()).toBe(4);expect(note).toHaveBeenCalledTimes(4);
 if(way==='shell reload'){f.owner.webContents.emit('did-finish-load');await turn();await turn();}
 else expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(true);
 expect(views()).toBe(5);expect(latestView(f).webContents.isDestroyed()).toBe(false);
 // One Reload makes one view; a later load of the shell adds no second.
 f.owner.webContents.emit('did-finish-load');await turn();expect(views()).toBe(5);
 f.owner.emit('closed');expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(false);
});
it('a chat process that goes with its closing window is not replaced',async()=>{
 const f=fixture();await f.ready;f.owner.isDestroyed=()=>true;
 crash(f.view,'killed');await turn();
 expect(f.owner.contentView.addChildView).toHaveBeenCalledTimes(1);
});
it.each(['a replaced view','a shell load'])('a chat view that cannot bind to the shell (%s) comes back with the next load',async way=>{
 const note=vi.fn(),f=fixture(Promise.resolve(),{note});await f.ready;const views=()=>f.owner.contentView.addChildView.mock.calls.length;
 // The shell's process is gone too: its frame is not the app's page.
 f.owner.webContents.mainFrame={url:'',parent:null};
 if(way==='a replaced view')crash(f.view);else f.owner.webContents.emit('did-finish-load');
 await turn();await turn();await turn();
 expect(latestView(f).webContents.isDestroyed()).toBe(true);expect(note).toHaveBeenCalledWith(expect.stringContaining('could not bind'));
 const before=views(),bound=boundStamps(f).length;
 f.owner.webContents.mainFrame={url:'app://botling/index.html',parent:null};f.owner.webContents.emit('did-finish-load');await turn();await turn();
 expect(views()).toBe(before+1);expect(latestView(f).webContents.isDestroyed()).toBe(false);expect(boundStamps(f).length).toBe(bound+1);
 f.owner.emit('closed');
});
it.each([
 {when:'the chat had the keyboard',had:true,window:true,shell:false,focused:1},
 {when:'a web page beside it has it',had:true,window:true,shell:false,page:true,focused:0},
 {when:'the chat was hidden first',had:true,window:true,shell:false,first:{bounds:null},focused:0},
 {when:'the chat was covered first',had:true,window:true,shell:false,first:{bounds:{x:200,y:60,width:600,height:600},occluded:true},focused:0},
 {when:'the chat did not have it',had:false,window:true,shell:false,focused:0},
 {when:'another app is in front',had:true,window:false,shell:false,focused:0},
 {when:'a shell field has it',had:true,window:true,shell:true,focused:0},
])('a replaced chat view takes the keyboard only when $when',async({had,window,shell,page,first,focused})=>{
 const f=fixture(),shellContents=Object.assign(f.owner.webContents,{isFocused:()=>shell});await f.ready;
 f.owner.isVisible=()=>true;f.owner.isFocused=()=>window;
 Object.assign(f.owner.contentView,{children:[{webContents:{isFocused:()=>page===true}}]});
 if(had)f.view.webContents.emit('focus');
 crash(f.view);await turn();await turn();
 const next=latestView(f),event={sender:shellContents,senderFrame:shellContents.mainFrame},bounds={x:200,y:60,width:600,height:600};
 expect(next.webContents.focus).not.toHaveBeenCalled();
 if(first)ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp:boundStamps(f).at(-1),...first});
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp:boundStamps(f).at(-1),bounds});
 ipcMain.emit(EDITOR_CHANNEL.layout,event,{stamp:boundStamps(f).at(-1),bounds});
 expect(next.webContents.focus).toHaveBeenCalledTimes(focused);
 f.owner.emit('closed');
});
it('a Reload Chat Page that fails to load (no crash) is followed by a new view at the next shell load',async()=>{
 const note=vi.fn(),f=fixture(Promise.resolve(),{note});await f.ready;const contents=f.view.webContents,views=()=>f.owner.contentView.addChildView.mock.calls.length;
 vi.mocked(contents.reloadIgnoringCache).mockImplementationOnce(()=>{queueMicrotask(()=>contents.emit('did-fail-load',{},-2,'ERR_FAILED',EDITOR_URL,true));});
 expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(false);
 expect(note).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('ERR_FAILED'));expect(views()).toBe(1);
 f.owner.webContents.emit('did-finish-load');await turn();await turn();
 expect(views()).toBe(2);expect(latestView(f).webContents.isDestroyed()).toBe(false);
 f.owner.emit('closed');
});
it('a crash during Reload Chat Page makes one new view and leaves nothing waiting',async()=>{
 const f=fixture();await f.ready;const contents=f.view.webContents,views=()=>f.owner.contentView.addChildView.mock.calls.length;
 vi.mocked(contents.reloadIgnoringCache).mockImplementationOnce(()=>{queueMicrotask(()=>crash(f.view));});
 expect(await reloadNativeEditor(asContents(f.owner.webContents))).toBe(false);await turn();await turn();
 expect(views()).toBe(2);
 // Only the new view's own listener follows the shell's loads.
 expect(f.owner.webContents.listenerCount('did-finish-load')).toBe(1);
 f.owner.webContents.emit('did-finish-load');await turn();expect(views()).toBe(2);
 f.owner.emit('closed');
});

it('only stages clipboard images from the bound editor root, then cleans up each temporary file',async()=>{
 const incoming = join(tempDir('clipboard-ipc'), 'incoming');
 const onDroppedFile = vi.fn(async (_botID: string, path: string) => {
  expect(basename(path)).toBe('CleanShot @2x.png');
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expectSameBytes(await readFile(path), bytes);
  return true;
 });
 const f = fixture(Promise.resolve(), { onDroppedFile, clipboardIncoming: incoming });
 const stamp = await f.ready, contents = f.view.webContents;
 const handle = foreign<(event:object,payload:object)=>Promise<unknown>>(
  vi.mocked(ipcMain.handle).mock.calls.find(call=>call[0]===EDITOR_CHANNEL.clipboardImage)![1],
 );
 const editor = {sender:contents,senderFrame:contents.mainFrame};
 const shell = {sender:f.owner.webContents,senderFrame:f.owner.webContents.mainFrame};
 const bytes = new Uint8Array(256 * 1024 + 1).fill(83);
 const packet = { stamp, botID:'MAIN', name:'CleanShot @2x.png', bytes:bytes.buffer };
 for (const value of [
  { ...packet, name:'../outside.png' },
  { ...packet, name:'nested\\outside.png' },
  { ...packet, name:'.env' },
  { ...packet, name:'pasted.png\n' },
  { ...packet, name:'圖'.repeat(70) + '.png' },
  { ...packet, bytes:new ArrayBuffer(MAX_CLIPBOARD_IMAGE_BYTES + 1) },
  { ...packet, bytes:new ArrayBuffer(0) },
  { ...packet, bytes:'not binary' },
  { ...packet, path:'/tmp/unowned.png' },
  { ...packet, botID:'../wrong' },
  { ...packet, stamp:{ ...stamp, documentGeneration:'old' } },
 ]) expect(await handle(editor,value)).toBe(false);
 expect(await handle(shell,packet)).toBe(false);
 expect(await handle({sender:contents,senderFrame:{url:EDITOR_URL}},packet)).toBe(false);
 await expect(stat(incoming)).rejects.toMatchObject({code:'ENOENT'});
 expect(onDroppedFile).not.toHaveBeenCalled();

 expect(await handle(editor,packet)).toBe(true);
 expect(onDroppedFile).toHaveBeenCalledExactlyOnceWith('MAIN', expect.any(String), true);
 expect(await readdir(incoming)).toEqual([]);
 onDroppedFile.mockRejectedValueOnce(new Error('backend write failed'));
 expect(await handle(editor,packet)).toBe(false);
 expect(await readdir(incoming)).toEqual([]);
});

it('never adds an attachment if staging cannot write to its incoming directory',async()=>{
 const incoming = join(tempDir('clipboard-write-failure'), 'occupied');
 await writeFile(incoming, 'original');
 const onDroppedFile = vi.fn(async () => true);
 const f = fixture(Promise.resolve(), { onDroppedFile, clipboardIncoming: incoming });
 const stamp = await f.ready, contents = f.view.webContents;
 const handle = foreign<(event:object,payload:object)=>Promise<unknown>>(
  vi.mocked(ipcMain.handle).mock.calls.find(call=>call[0]===EDITOR_CHANNEL.clipboardImage)![1],
 );
 const packet = { stamp, botID:'MAIN', name:'pasted.png', bytes:new ArrayBuffer(10) };
 expect(await handle({sender:contents,senderFrame:contents.mainFrame},packet)).toBe(false);
 expect(onDroppedFile).not.toHaveBeenCalled();
 expect(await readFile(incoming,'utf8')).toBe('original');
});

/** The window's staging handler over a fresh view, with the bot's editor as the sender. */
async function staging(onDroppedFile:NonNullable<Parameters<typeof prepareNativeEditorHost>[4]>['onDroppedFile']){
 const f=fixture(Promise.resolve(),{onDroppedFile,clipboardIncoming:join(tempDir('clipboard-answer'),'incoming')});
 const stamp=await f.ready,contents=f.view.webContents;
 const handle=foreign<(event:object,payload:unknown)=>Promise<unknown>>(vi.mocked(ipcMain.handle).mock.calls.find(call=>call[0]===EDITOR_CHANNEL.clipboardImage)![1]);
 return{stamp,invoke:(payload:unknown)=>handle({sender:contents,senderFrame:contents.mainFrame},payload)};
}
it('stages one clipboard file at a time: a second one sent meanwhile is refused',async()=>{
 const onDroppedFile=vi.fn(async()=>true),f=await staging(onDroppedFile);
 const packet={stamp:f.stamp,botID:'MAIN',name:'pasted.png',bytes:new ArrayBuffer(10)};
 expect(await Promise.all([f.invoke(packet),f.invoke(packet)])).toEqual([true,false]);
 expect(onDroppedFile).toHaveBeenCalledTimes(1);
});
const refused=(detail:string)=>({ok:false as const,error:wireError({kind:'refused',reason:'invalid',detail} as Parameters<typeof wireError>[0])});
it.each([
 {answer:refused('bad_request: At most 50 attachments can wait in a chat.'),shown:'At most 50 attachments can wait in a chat.'},
 {answer:refused("ENOSPC: no space left on device, write '/home/u/incoming/x'"),shown:'Could not attach the pasted file.'},
 {answer:refused('internal: /home/u/incoming/x'),shown:'Could not attach the pasted file.'},
])('a large file the core refuses says: $shown',async({answer,shown})=>{
 const f=await staging(async()=>attachAnswer(answer));
 const listeners=new Map<string,(event:unknown,value:unknown)=>void>();
 const bridge=editorBridge({on:(channel,listener)=>listeners.set(channel,listener),send:()=>{},invoke:(_channel,payload)=>f.invoke(payload)},'editor');
 listeners.get(EDITOR_CHANNEL.bound)!({},f.stamp);
 await expect(bridge.attachClipboardImage('pasted.png',new ArrayBuffer(10),'MAIN')).rejects.toHaveProperty('message',shown);
});
