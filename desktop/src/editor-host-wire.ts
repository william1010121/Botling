// Native-editor transport. Never a core-command or editing-event bridge.
import {isPreviewRequest,validCardPreviewFields} from './contract/card-preview';
import {isChatDiagram,isChatDiagramId} from './contract/chat-diagram';
import {isChatHtmlBase64,isHtmlSplit} from './contract/html-render';
import {FILE_DATA_LIMIT} from './contract/editor-card';
import {guard,stringUpTo} from './contract/guard';
import type {WaitRow} from './contract/waits';
const text=(max:number)=>guard(stringUpTo(max).min(1));
const botId=text(160),messageId=text(4000),ticketId=text(16),ticketWords=text(2000),quoteText=text(200_000);
export const INLINE_VISUAL_URLS = ["botling-chat://chat/plotly.html", "botling-chat://chat/block.html"];
export const isInlineVisualUrl = (url: string) => INLINE_VISUAL_URLS.includes(url);
export const PASSIVE_CHAT_QUERY = "passiveChat=1";
export const EDITOR_URL='botling-chat://chat/chat.html?nativeHost=1';
export const EDITOR_ARGUMENT='--botling-editor-host=1';
export const EDITOR_CHANNEL={up:'botling:editor:up',down:'botling:editor:down',bound:'botling:editor:bound',unbound:'botling:editor:unbound',shell:'botling:editor:shell',layout:'botling:editor:layout',snapshot:'botling:editor:snapshot',
 /** A file dropped on the chat, by the path the editor's preload read from the File itself (never a page string). */
 drop:'botling:editor:drop',clipboardImage:'botling:editor:clipboard-image'} as const;
export interface EditorStamp {surfaceId:string;documentGeneration:string}
export interface EditorPacket {stamp:EditorStamp;message:unknown}
const object=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function isEditorStamp(v:unknown):v is EditorStamp {
  return object(v)&&Object.keys(v).length===2&&['surfaceId','documentGeneration'].every(k=>typeof v[k]==='string'&&/^[A-Za-z0-9-]{1,80}$/.test(v[k]));
}
export function editorPreloadAllowed(mainFrame:boolean,url:string,argv:string[]):boolean {return mainFrame&&url===EDITOR_URL&&argv.includes(EDITOR_ARGUMENT);}
function bounded(value:unknown,limit:number):boolean {try{const text=JSON.stringify(value);return typeof text==='string'&&new TextEncoder().encode(text).length<=limit;}catch{return false;}}
/** A pasted or dropped file the page read (`addFileData`): its base64 may be up to the contract's
 * FILE_DATA_LIMIT (a screenshot is megabytes), so it is checked on its own and the rest of the
 * message still has the 1 MB cap. Anything else shaped differently is not file data. */
function fileData(value:Record<string,any>):Record<string,any>|null {
 const action=value.action;
 if(value.botling!=='action'||!object(action)||action.type!=='addFileData')return null;
 if(Object.keys(action).some(key=>!['type','name','base64','botID','requestID'].includes(key))||typeof action.name!=='string'||action.name.length<1||action.name.length>255)return null;
 if(action.botID!==undefined&&(typeof action.botID!=='string'||action.botID.length<1||action.botID.length>160))return null;
 if(action.requestID!==undefined&&(typeof action.requestID!=='string'||action.requestID.length<1||action.requestID.length>80))return null;
 const base64=action.base64;
 if(typeof base64!=='string'||base64.length<1||base64.length>FILE_DATA_LIMIT||!/^[A-Za-z0-9+/=]+$/.test(base64))return null;
 return {...value,action:{...action,base64:''}};
}
/** The most characters of a component frame's page the chat may hand to the shell: the library's inline-chart page alone is about 214 000, a token board with its data 300 000 (the whole message still has to fit the wire's 1 MiB of bytes below). */
const PAGE_HTML_LIMIT=1_000_000;
type Direction = 'up' | 'down';
type MessageGuard = true | ((value: Record<string,any>) => boolean);
const barFrame=(v:unknown)=>v==='compact'||v==='expanded';
const keys=(v:Record<string,any>,allowed:string[])=>Object.keys(v).every(key=>allowed.includes(key));

// Every field of a row, by the type: one left out here drops the whole answer, and the pane shows nothing.
const WAIT_ROW_KEYS=Object.keys({id:true,kind:true,name:true,real:true,on:true,startedAt:true,line:true,output:true,unread:true,changedAt:true,stalled:true,
  lastCheck:true,broken:true,progress:true,label:true,unreadable:true,command:true,said:true} satisfies Record<keyof WaitRow,true>);

const messageGuards: Record<Direction, Record<string, MessageGuard>> = {
 up: {
  composerBarAsk: value => keys(value,['botling']),
  composerBarFrame: value => keys(value,['botling','frame','data'])&&barFrame(value.frame),
  // The floating chat's buttons (or Esc) and how far its header or corner grip was dragged.
  floatAct: value => keys(value,['botling','act'])&&['collapse','dock','float','reset'].includes(value.act),
  floatDrag: value => keys(value,['botling','kind','phase','dx','dy'])&&['move','resize'].includes(value.kind)
   &&['start','move','end'].includes(value.phase)&&['dx','dy'].every(key=>typeof value[key]==='number'&&Number.isFinite(value[key])&&Math.abs(value[key])<=100_000),
  action: value => object(value.action)&&typeof value.action.type==='string'&&value.action.type.length<=80
   &&(value.action.type!=='componentCommand'||validCardPreviewFields(value.action))&&!['keydown','keyup','keypress','insertText','editReplay'].includes(value.action.type),
  stop: true,
  page: value => Number.isSafeInteger(value.id)&&value.id>=0&&typeof value.html==='string'&&value.html.length<=PAGE_HTML_LIMIT,
  hostObservation: value => (value.chatId===null||typeof value.chatId==='string'&&value.chatId.length<=160)&&Number.isSafeInteger(value.intentEpoch)&&value.intentEpoch>=0&&Number.isSafeInteger(value.revision)&&value.revision>=0,
 },
 down: {
  htmlRender: value => keys(value,['botling','id','html','split','retry'])&&(value.retry===undefined||value.retry===true)&&isChatDiagramId(value.id)&&(value.html===null||isChatHtmlBase64(value.html))&&(value.split===undefined||isHtmlSplit(value.split)),
  chatDiagram: value => keys(value,['botling','id','value'])&&isChatDiagramId(value.id)&&(value.value===null||isChatDiagram(value.value)),
  composerModelsResult: value => {
   if(!Number.isSafeInteger(value.requestID)||value.requestID<1||!keys(value,['botling','requestID','value','error']))return false;
   if(value.error!==undefined)return typeof value.error==='string'&&value.error.length<=4096&&value.value===undefined;
   const result=value.value;if(!object(result))return false;
   if(Array.isArray(result.models))return ['ready','signed-out','unsupported','unavailable','error'].includes(result.status)&&typeof result.message==='string'&&result.models.length<=500&&result.models.every((m:unknown)=>object(m)&&typeof m.id==='string'&&typeof m.name==='string'&&typeof m.isDefault==='boolean'&&(m.efforts===null||Array.isArray(m.efforts)&&m.efforts.every((e:unknown)=>typeof e==='string')));
   return typeof result.botId==='string'&&Array.isArray(result.engines)&&result.engines.every((e:unknown)=>['claude','codex','agy'].includes(String(e)))&&['model','codexModel','agyModel','effort'].every(key=>result[key]===null||typeof result[key]==='string');
  },
  projectFilesResult: value => {
   if(!Number.isSafeInteger(value.requestID)||value.requestID<1||!keys(value,['botling','requestID','value','error']))return false;
   if(value.error!==undefined)return typeof value.error==='string'&&value.error.length<=4096&&value.value===undefined;
   const result=value.value;if(!object(result))return false;
   if(Array.isArray(result.files))return result.files.length<=40&&typeof result.limited==='boolean'&&result.files.every((file:unknown)=>object(file)&&typeof file.path==='string'&&file.path.length<=4096&&typeof file.url==='string'&&file.url.startsWith('file:')&&file.url.length<=16384);
   return typeof result.text==='string'&&result.text.length<=32768&&['text','truncated','binary','unavailable'].includes(result.status);
  },
  composerResult: value => keys(value,['botling','requestID','ok','error','uncertain'])&&typeof value.requestID==='string'&&value.requestID.length>0&&value.requestID.length<=80&&typeof value.ok==='boolean'&&(value.error===undefined||typeof value.error==='string'&&value.error.length<=4096)
   &&(value.uncertain===undefined||value.uncertain===true&&value.ok===false&&value.error===undefined),
  // A plugin's composerBar view (chat-frame/composer-bar.ts), its two card pages and replies to its frames.
  composerBar: value => {
   const bar=value.bar;if(!keys(value,['botling','bar']))return false;if(bar===null)return true;
   return object(bar)&&keys(bar,['plugin','view','title','width','compact','expanded'])&&['plugin','view','title'].every(key=>typeof bar[key]==='string'&&bar[key].length<=200)
    &&Number.isInteger(bar.width)&&bar.width>=80&&bar.width<=480&&['compact','expanded'].every(key=>typeof bar[key]==='string'&&bar[key].startsWith('botling-card://page/')&&bar[key].length<=200);
  },
  composerBarReply: value => keys(value,['botling','frame','data'])&&barFrame(value.frame),
  // A plugin frame's quote for the native chat's input box (the Note's 問, renderer/composer-quote.ts askChatToQuote).
  // The answer goes up as an action. Text is limited by the frame protocol's QUOTE_MAX (200 000 characters).
  composerQuote: value => keys(value,['botling','requestID','botID','text','focus'])&&Number.isSafeInteger(value.requestID)&&value.requestID>=1
   &&botId(value.botID)&&quoteText(value.text)&&typeof value.focus==='boolean',
  // A plugin frame's botling.openChat(botId, messageId). The id follows frame-protocol's ARG_MAX (4 000 characters).
  jumpTo: value => keys(value,['botling','botID','messageID'])&&botId(value.botID)
   &&messageId(value.messageID),
  // The cards pinned in the ticket pane, the answer to its watch (ChatFrame.tsx, Web/src/tickets.ts setCards).
  ticketCards: value => keys(value,['botling','botID','cards'])&&botId(value.botID)
   &&Array.isArray(value.cards)&&value.cards.length<=300&&value.cards.every(card=>object(card)&&keys(card,['key','messageId','renderId','rev'])
   &&Object.values(card).every(field=>typeof field==='string'&&field.length<=200)),
  // The right pane's rows (ChatFrame.tsx, Web/src/waits.ts): words and times about this chat's own workers and commands.
  waitRows: value => keys(value,['botling','botID','rows'])&&botId(value.botID)&&(value.rows===null
   ||Array.isArray(value.rows)&&value.rows.length<=60&&value.rows.every(row=>object(row)&&
     keys(row,WAIT_ROW_KEYS)
   &&typeof row.id==='string'&&typeof row.name==='string'&&object(row.on))),
  // A press beside the floating worker window (renderer/WorkerWindow.tsx): where in the chat page, as fractions.
  pressRow: value => keys(value,['botling','x','y'])&&Number.isFinite(value.x)&&Number.isFinite(value.y),
  // The floating small report's "bring into chat" (renderer/TicketReport.tsx): a ticket id and the quote naming it.
  ticketAsk: value => keys(value,['botling','botID','ticket','words'])&&botId(value.botID)
   &&ticketId(value.ticket)&&ticketWords(value.words),
  // The floating chat (renderer/FloatingChat.tsx, chat-frame/float-chrome.ts): the panel's header (null: none).
  floatChrome: value => {
   const chrome=value.chrome;if(!keys(value,['botling','chrome']))return false;if(chrome===null)return true;
   return object(chrome)&&keys(chrome,['name','status','tone','face','docked'])&&['name','status'].every(key=>typeof chrome[key]==='string'&&chrome[key].length<=200)
    &&['idle','working','waiting'].includes(chrome.tone)&&typeof chrome.docked==='boolean'
    &&(chrome.face===null||typeof chrome.face==='string'&&chrome.face.startsWith('data:image/')&&chrome.face.length<=4*1024*1024);
  },
  // A card's pick or typed answer did not land (chat-frame/ChatFrame.tsx): the typed words go back to the card.
  answerFailed: value => keys(value,['botling','botID','messageID','words'])&&botId(value.botID)
   &&messageId(value.messageID)&&Array.isArray(value.words)&&value.words.length<=16&&value.words.every(word=>typeof word==='string'),
  // A plugin command that a chat web part registered, run from the app page (App.tsx runPluginCommand).
  runCommand: value => keys(value,['botling','id'])&&typeof value.id==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(value.id),
  previewReply: value => keys(value,['botling','request'])&&isPreviewRequest(value.request),
  // How the app page's ApprovalSheet answered a web part's ask (App.tsx approvalRequest).
  approvalReply: value => keys(value,['botling','requestId','allowed'])&&Number.isSafeInteger(value.requestId)&&value.requestId>=0&&typeof value.allowed==='boolean',
  // Tokens set by plugins (chat-frame/entry.ts, Web/src/component-tokens.ts).
  componentTokens: value => keys(value,['botling','tokens'])&&object(value.tokens)&&Object.keys(value.tokens).length<=64
   &&Object.entries(value.tokens).every(([name,token])=>name.length<=64&&typeof token==='string'&&token.length<=100),
  shortcuts: true,
  state: true,
  stateDelta: true,
  answerWithSaved: true,
  page: true,
  plugins: true,
  hostReply: true,
  taskOutput: true,
  detailReply: true,
  focus: true,
 },
};

export function editorMessageKinds(direction: Direction): string[] {
 return Object.keys(messageGuards[direction]);
}

export function editorMessageAllowed(direction: Direction,value:unknown):boolean {
 if(!object(value))return false;
 const kind=value.botling;
 const guards=messageGuards[direction];
 if(typeof kind!=='string'||!Object.hasOwn(guards,kind))return false;
 const file=direction==='up'?fileData(value):null;
 if(!bounded(file??value,direction==='up'?1024*1024:16*1024*1024))return false;
 const guard=guards[kind];
 return guard===true||guard(value);
}
export function isEditorPacket(direction:'up'|'down',v:unknown):v is EditorPacket {return object(v)&&Object.keys(v).length===2&&isEditorStamp(v.stamp)&&editorMessageAllowed(direction,v.message);}
