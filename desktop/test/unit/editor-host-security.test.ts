import {beforeEach,afterEach,expect,it,vi} from 'vitest';
import {EditorHostBoundary,type EditorContents} from '../../src/main/editor-host-boundary';
import {EDITOR_URL,EDITOR_ARGUMENT,EDITOR_CHANNEL,editorMessageAllowed,editorPreloadAllowed} from '../../src/editor-host-wire';
import {editorBridge} from '../../src/preload/editor-bridge';
const peer=(id:number,url:string):EditorContents=>({id,mainFrame:{url},isDestroyed:()=>false});
const shell=()=>peer(1,'app://botling/index.html'),editor=()=>peer(2,EDITOR_URL);
const message={botling:'stop'};
it('routes editor messages and state only between the registered independent root documents',()=>{
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b);
 expect(boundary.route('up',{sender:b,senderFrame:b.mainFrame},{stamp,message})?.recipient).toBe(a);
 expect(boundary.route('down',{sender:a,senderFrame:a.mainFrame},{stamp,message:{botling:'state',state:{},extras:{}}})?.recipient).toBe(b);
});
it('a leaked stamp, same numeric id, copied URL or child frame cannot confer sender authority',()=>{
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b);
 for(const event of [{sender:peer(2,EDITOR_URL),senderFrame:b.mainFrame},{sender:b,senderFrame:{url:EDITOR_URL}},{sender:a,senderFrame:a.mainFrame},{sender:b,senderFrame:null}])expect(boundary.route('up',event,{stamp,message})).toBeNull();
 expect(boundary.route('up',{sender:b,senderFrame:b.mainFrame},{stamp:{...stamp,documentGeneration:'forged'},message})).toBeNull();
});
it('revokes on document identity, URL, owner lifetime or explicit close; old observations cannot revive it',()=>{
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b),event={sender:b,senderFrame:b.mainFrame};
 a.mainFrame={url:'app://botling/index.html'};expect(boundary.route('up',event,{stamp,message})).toBeNull();boundary.revoke(a);
 const fresh=boundary.bind(a,b,stamp.surfaceId);expect(fresh.surfaceId).toBe(stamp.surfaceId);expect(fresh.documentGeneration).not.toBe(stamp.documentGeneration);expect(boundary.route('up',event,{stamp,message})).toBeNull();
 b.mainFrame.url='https://example.invalid';expect(boundary.route('up',event,{stamp:fresh,message})).toBeNull();b.mainFrame.url=EDITOR_URL;a.isDestroyed=()=>true;expect(boundary.route('up',event,{stamp:fresh,message})).toBeNull();
});
it('does not bind a second editor, privileged/plugin shared document, wrong route or credentials',()=>{
 const boundary=new EditorHostBoundary(),a=shell(),b=editor();boundary.bind(a,b);expect(()=>boundary.bind(a,peer(3,EDITOR_URL))).toThrow(/already bound/);expect(()=>new EditorHostBoundary().bind(a,a)).toThrow();
 for(const url of ['app://botling/index.html','botling-chat://chat/chat.html','botling-chat://user@chat/chat.html?nativeHost=1','botling-chat://chat.evil/chat.html?nativeHost=1'])expect(()=>new EditorHostBoundary().bind(shell(),peer(4,url))).toThrow();
});
it.each(['settings.set','updates.restart','plugins.install'])('editor cannot inject core command %s',type=>{
 expect(editorMessageAllowed('up',{botling:'request',id:1,cmd:{type}})).toBe(false);expect(editorMessageAllowed('up',{v:10,id:'forged',cmd:{type}})).toBe(false);
});
it('contains no key/composition/recovery replay route, rejects malformed and oversized values',()=>{
 for(const botling of ['keydown','keyup','keypress','insertText','recoverFocus','focus','state','plugins'])expect(editorMessageAllowed('up',{botling})).toBe(false);
 for(const botling of ['recoverFocus','keydown','insertText'])expect(editorMessageAllowed('down',{botling})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'focus'})).toBe(true);
 const cyclic:any={botling:'action',action:{type:'send'}};cyclic.self=cyclic;expect(editorMessageAllowed('up',cyclic)).toBe(false);expect(editorMessageAllowed('up',{botling:'page',id:1,html:'x'.repeat(1024*1024+1)})).toBe(false);
});
it('keeps existing action/link provenance as data for the unchanged shell/core authorization',()=>{
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b),action={botling:'action',linkSource:'component',linkMessageId:'own-reply',action:{type:'openExternal',url:'file:///synthetic/only'}};
 const result=boundary.route('up',{sender:b,senderFrame:b.mainFrame},{stamp,message:action});expect(result?.packet.message).toBe(action);expect(result?.recipient).toBe(a); // no openExternal/core call here
});
it('narrow bridge is inert before binding and sends no event object, arbitrary core IPC or trace sink',()=>{
 const callbacks=new Map<string,Function>(),send=vi.fn(),bridge=editorBridge({on:(channel,fn)=>callbacks.set(channel,fn),send},'editor'),stamp={surfaceId:'surface',documentGeneration:'document'};
 expect(bridge.post(message)).toBe(false);callbacks.get(EDITOR_CHANNEL.bound)!({secretEvent:'not forwarded'},stamp);
 const received=vi.fn();bridge.subscribe(received);expect(received.mock.calls[0][0]).toEqual({stamp,bound:true});expect(bridge.post(message)).toBe(true);expect(send).toHaveBeenCalledExactlyOnceWith(EDITOR_CHANNEL.up,{stamp,message});
 expect(bridge.layout({x:0,y:0,width:10,height:10})).toBe(false);expect(bridge.post({botling:'request',id:2,cmd:{type:'updates.restart'}})).toBe(false);expect(send).toHaveBeenCalledTimes(1);
 callbacks.get(EDITOR_CHANNEL.down)!({}, {stamp:{...stamp,documentGeneration:'old'},message:{botling:'state'}});expect(received).toHaveBeenCalledTimes(1);
 callbacks.get(EDITOR_CHANNEL.unbound)!({},stamp);expect(bridge.current()).toBeNull();expect(bridge.post(message)).toBe(false);expect(send).toHaveBeenCalledTimes(1);expect(received.mock.calls.at(-1)![0]).toEqual({stamp,unbound:true});
});
it('binds only a stamp of exactly two well-formed ids: another key or another id shape is refused',()=>{
 const callbacks=new Map<string,Function>(),bridge=editorBridge({on:(channel,fn)=>callbacks.set(channel,fn),send:vi.fn()},'editor'),stamp={surfaceId:'surface',documentGeneration:'document'};
 for(const refused of [{...stamp,extra:'x'},{...stamp,surfaceId:'two words'},{...stamp,surfaceId:''},{...stamp,documentGeneration:'../document'},{...stamp,documentGeneration:'d'.repeat(81)}]){
  callbacks.get(EDITOR_CHANNEL.bound)!({},refused);expect(bridge.current(),JSON.stringify(refused)).toBeNull();
 }
 callbacks.get(EDITOR_CHANNEL.bound)!({},stamp);expect(bridge.current()).toEqual(stamp);
});
it('preload requires the exact native root, main frame and main-provided argument together',()=>{
 expect(editorPreloadAllowed(true,EDITOR_URL,[EDITOR_ARGUMENT])).toBe(true);
 for(const [main,url,args] of [[false,EDITOR_URL,[EDITOR_ARGUMENT]],[true,'app://botling/index.html',[EDITOR_ARGUMENT]],[true,EDITOR_URL,[]],[true,EDITOR_URL+'&extra=1',[EDITOR_ARGUMENT]]] as const)expect(editorPreloadAllowed(main,url,[...args])).toBe(false);
});
const mock=vi.hoisted(()=>({expose:vi.fn(),send:vi.fn(),on:vi.fn()}));
vi.mock('electron',()=>({contextBridge:{exposeInMainWorld:mock.expose},ipcRenderer:{send:mock.send,on:mock.on}}));
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();});afterEach(()=>vi.unstubAllGlobals());
it('actual native preload exposes only the narrow bridge, never window.botling or test trace',async()=>{
 vi.stubGlobal('process',{...process,isMainFrame:true,argv:[EDITOR_ARGUMENT,'--botling-test-trace=1']});vi.stubGlobal('location',{href:EDITOR_URL});await import('../../src/preload/editor-host');expect(mock.expose.mock.calls.map(call=>call[0])).toEqual(['botlingEditor']);
});
it('actual native preload exposes nothing if loaded into a card or foreign document',async()=>{
 vi.stubGlobal('process',{...process,isMainFrame:false,argv:[EDITOR_ARGUMENT]});vi.stubGlobal('location',{href:EDITOR_URL});await import('../../src/preload/editor-host');expect(mock.expose).not.toHaveBeenCalled();
});

it('delivers decoded snapshot metadata only to the authenticated shell bridge, with no event object or editor acknowledgement authority',()=>{
 const callbacks=new Map<string,Function>(),send=vi.fn(),bridge=editorBridge({on:(channel,fn)=>callbacks.set(channel,fn),send},'shell');
 const stamp={surfaceId:'surface',documentGeneration:'document'},image='data:image/png;base64,AA==';
 callbacks.get(EDITOR_CHANNEL.bound)!({},stamp);
 const receive=vi.fn();bridge.subscribe(receive);receive.mockClear();
 callbacks.get(EDITOR_CHANNEL.snapshot)!({secretEvent:'never forwarded'},{stamp:{...stamp,documentGeneration:'stale'},image,revision:1});
 callbacks.get(EDITOR_CHANNEL.snapshot)!({}, {stamp,image:'file:///synthetic.png',revision:1});
 expect(receive).not.toHaveBeenCalled();
 callbacks.get(EDITOR_CHANNEL.snapshot)!({secretEvent:'never forwarded'},{stamp,image,revision:1});
 expect(receive).toHaveBeenCalledExactlyOnceWith({stamp,snapshot:image,revision:1});
 expect(bridge.snapshotReady(1)).toBe(true);
 expect(send).toHaveBeenCalledExactlyOnceWith(EDITOR_CHANNEL.layout,{stamp,snapshotReady:1});
 const editorCallbacks=new Map<string,Function>();
 const editor=editorBridge({on:(channel,fn)=>editorCallbacks.set(channel,fn),send},'editor');
 editorCallbacks.get(EDITOR_CHANNEL.bound)!({},stamp);
 expect(editorCallbacks.has(EDITOR_CHANNEL.snapshot)).toBe(false);
 expect(editor.snapshotReady(1)).toBe(false);
 expect(send).toHaveBeenCalledTimes(1);
});

it('routes state deltas only down the authenticated pair and rejects stale stamps or upward injection',()=>{
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b);
 const delta={botling:'stateDelta',botID:'B',baseRevision:1,revision:2,patch:{order:['m'],changed:[]},extras:{botId:'B',running:false,states:{}}};
 const shellEvent={sender:a,senderFrame:a.mainFrame};
 expect(boundary.route('down',shellEvent,{stamp,message:delta})?.recipient).toBe(b);
 expect(boundary.route('up',{sender:b,senderFrame:b.mainFrame},{stamp,message:delta})).toBeNull();
 expect(boundary.route('down',shellEvent,{stamp:{...stamp,documentGeneration:'stale'},message:delta})).toBeNull();
 const callbacks=new Map<string,Function>(),send=vi.fn(),bridge=editorBridge({on:(channel,fn)=>callbacks.set(channel,fn),send},'shell');
 expect(bridge.post(delta)).toBe(false);
 callbacks.get(EDITOR_CHANNEL.bound)!({},stamp);
 expect(bridge.post(delta)).toBe(true);
 expect(send).toHaveBeenCalledExactlyOnceWith(EDITOR_CHANNEL.down,{stamp,message:delta});
});
it('passes a composerBar view through the native chat: its spec and replies down, its frames\' messages and the ask up, in their shapes only',()=>{
 const bar={plugin:'ccb-session-usage',view:'ccb-session-usage.bar',title:'Session usage',width:260,compact:'botling-card://page/aa',expanded:'botling-card://page/bb'};
 expect(editorMessageAllowed('down',{botling:'composerBar',bar})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'composerBar',bar:null})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'composerBar',bar:{...bar,compact:'https://evil.example/'}})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'composerBar',bar:{...bar,width:9999}})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'composerBarReply',frame:'compact',data:{ccb:'reply',id:1,ok:true,value:3}})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'composerBarReply',frame:'other',data:{}})).toBe(false);
 expect(editorMessageAllowed('up',{botling:'composerBarAsk'})).toBe(true);
 expect(editorMessageAllowed('up',{botling:'composerBarAsk',extra:1})).toBe(false);
 expect(editorMessageAllowed('up',{botling:'composerBarFrame',frame:'expanded',data:{ccb:'call',id:1,method:'usage',params:null}})).toBe(true);
 expect(editorMessageAllowed('up',{botling:'composerBarFrame',frame:'expanded',data:{},more:1})).toBe(false);
 expect(editorMessageAllowed('up',{botling:'composerBarFrame',frame:'nope',data:{}})).toBe(false);
});
it('passes a plugin command the shell asks the chat page to run, and how a page approval ended, in their shapes only',()=>{
 // App.tsx runPluginCommand → chat-frame/entry.ts window.ccb.runCommand (a key, menu or palette run in the app page for a web part's command).
 expect(editorMessageAllowed('down',{botling:'runCommand',id:'ccb-teams.open'})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'runCommand',id:'bad id with spaces'})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'runCommand',id:'x.y',args:['a']})).toBe(false);
 // App.tsx approvalRequest → chat-frame/entry.ts window.ccb.approvalReply (botling.board's pin commands wait for it).
 expect(editorMessageAllowed('down',{botling:'approvalReply',requestId:3,allowed:true})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'approvalReply',requestId:3,allowed:'yes'})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'approvalReply',requestId:-1,allowed:false})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'approvalReply',requestId:3,allowed:true,extra:1})).toBe(false);
 // The component tokens plugins set (ChatFrame.pushTokens → chat-frame/entry.ts setComponentTokens): the whole set, down only.
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:{}})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:{'--ccb-density-space':'4px'}})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:{'--ccb-a':4}})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:{['--ccb-'+'a'.repeat(60)]:'1px'}})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:{'--ccb-a':'x'.repeat(101)}})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:Object.fromEntries(Array.from({length:65},(_,i)=>['--ccb-n'+i,'1px']))})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:['--ccb-a']})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'componentTokens',tokens:{},extra:1})).toBe(false);
 expect(editorMessageAllowed('up',{botling:'componentTokens',tokens:{}})).toBe(false);
 // Sent only to an iframe chat page (the takeover's), never across this wire: still refused.
 expect(editorMessageAllowed('down',{botling:'pluginEvent',plugin:'x',name:'y',data:null})).toBe(false);
});
it('passes a plugin frame\'s quote (the Note\'s 問) down to the native chat and its answer up, in their shapes only',()=>{
 const ask={botling:'composerQuote',requestID:1,botID:'6A0B0000-0000-4000-8000-000000000040',text:'> 〔Note #c1〕\n> a cell',focus:true};
 // The shell posts exactly this (composer-quote.ts askChatToQuote); before this passed, the native chat never heard it, the
 // quote timed out after 3 s as "not inserted" and the Note fell back to a copy that usually failed.
 expect(editorMessageAllowed('down',ask)).toBe(true);
 expect(editorMessageAllowed('down',{...ask,focus:false})).toBe(true);
 expect(editorMessageAllowed('down',{...ask,text:'x'.repeat(200_000)})).toBe(true);
 expect(editorMessageAllowed('down',{...ask,text:'x'.repeat(200_001)})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,text:''})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,botID:''})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,botID:'b'.repeat(161)})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,requestID:0})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,requestID:'1'})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,focus:'yes'})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,plugin:'botling.note'})).toBe(false);
 // Strings, not things with a length (a reviewer's probe: the typeof checks).
 expect(editorMessageAllowed('down',{...ask,botID:['b']})).toBe(false);
 expect(editorMessageAllowed('down',{...ask,text:['x']})).toBe(false);
 // Only down: the chat page cannot quote into itself over the up wire.
 expect(editorMessageAllowed('up',ask)).toBe(false);
 // The answer is an ordinary action; it already passes.
 expect(editorMessageAllowed('up',{botling:'action',action:{type:'composerQuoteResult',requestID:1,inserted:true}})).toBe(true);
 // And through the real boundary (what main routes), not just the validator.
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b);
 expect(boundary.route('down',{sender:a,senderFrame:a.mainFrame},{stamp,message:ask})?.recipient).toBe(b);
 expect(boundary.route('up',{sender:b,senderFrame:b.mainFrame},{stamp,message:{botling:'action',action:{type:'composerQuoteResult',requestID:1,inserted:true}}})?.recipient).toBe(a);
});
it('passes a plugin\'s botling.openChat(botId, messageId) line down to the native chat, in its shape only',()=>{
 const jump={botling:'jumpTo',botID:'6A0B0000-0000-4000-8000-000000000040',messageID:'m7'};
 // app-hooks.ts posts exactly this; before this passed the native chat opened but never went to the line.
 expect(editorMessageAllowed('down',jump)).toBe(true);
 expect(editorMessageAllowed('down',{...jump,messageID:'m'.repeat(4000)})).toBe(true);
 expect(editorMessageAllowed('down',{...jump,messageID:'m'.repeat(4001)})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,messageID:''})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,messageID:7})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,messageID:['m7']})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,botID:''})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,botID:'b'.repeat(161)})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,botID:['b']})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'jumpTo',messageID:'m7'})).toBe(false);
 expect(editorMessageAllowed('down',{...jump,extra:1})).toBe(false);
 expect(editorMessageAllowed('up',jump)).toBe(false);
 const boundary=new EditorHostBoundary(),a=shell(),b=editor(),stamp=boundary.bind(a,b);
 expect(boundary.route('down',{sender:a,senderFrame:a.mainFrame},{stamp,message:jump})?.recipient).toBe(b);
});
it('passes the floating chat\'s header down and its buttons and drags up, nothing else shaped like them',()=>{
 const chrome={name:'botling',status:'Writing…',tone:'working',face:'data:image/svg+xml;base64,PHN2Zz4=',docked:false};
 expect(editorMessageAllowed('down',{botling:'floatChrome',chrome})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'floatChrome',chrome:null})).toBe(true);
 expect(editorMessageAllowed('down',{botling:'floatChrome',chrome:{...chrome,face:null}})).toBe(true);
 for(const bad of [{...chrome,face:'https://example.invalid/x.png'},{...chrome,tone:'loud'},{...chrome,docked:'no'},{...chrome,extra:1},{...chrome,name:'x'.repeat(201)}])
  expect(editorMessageAllowed('down',{botling:'floatChrome',chrome:bad})).toBe(false);
 expect(editorMessageAllowed('up',{botling:'floatChrome',chrome:null})).toBe(false);
 for(const act of ['collapse','dock','float','reset'])expect(editorMessageAllowed('up',{botling:'floatAct',act})).toBe(true);
 expect(editorMessageAllowed('up',{botling:'floatAct',act:'close-window'})).toBe(false);
 expect(editorMessageAllowed('down',{botling:'floatAct',act:'collapse'})).toBe(false);
 expect(editorMessageAllowed('up',{botling:'floatDrag',kind:'move',phase:'move',dx:-12,dy:30.5})).toBe(true);
 for(const bad of [{kind:'spin',phase:'move',dx:0,dy:0},{kind:'move',phase:'move',dx:Infinity,dy:0},{kind:'resize',phase:'end',dx:'1',dy:0},{kind:'move',phase:'start',dx:0,dy:0,x:1}])
  expect(editorMessageAllowed('up',{botling:'floatDrag',...bad})).toBe(false);
});

it('delivers the preview acknowledgement only to the editor for one request UUID', () => {
 const ack = {botling:'previewReply', request:'01234567-89ab-4def-a123-0123456789ab'};
 expect(editorMessageAllowed('down',ack)).toBe(true);
 expect(editorMessageAllowed('up',ack)).toBe(false);
 for(const request of [1,'','short',ack.request+'0']) expect(editorMessageAllowed('down',{...ack,request})).toBe(false);
 expect(editorMessageAllowed('down',{...ack,command:'pwd'})).toBe(false);
});
