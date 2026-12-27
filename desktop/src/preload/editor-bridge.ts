import {EDITOR_CHANNEL,isEditorPacket,isEditorStamp,type EditorStamp,type EditorPacket} from '../editor-host-wire';
type Notice = EditorPacket|{stamp:EditorStamp;bound:true}|{stamp:EditorStamp;unbound:true}|{stamp:EditorStamp;snapshot:string|null;revision:number};
interface Transport {on(channel:string,listener:(event:unknown,value:unknown)=>void):unknown;send(channel:string,value:unknown):void;invoke?(channel:string,value:unknown):Promise<unknown>}
/** `pathForFile` (editor only): the on-disk path of a File the user dropped (webUtils.getPathForFile); '' when it has none. */
export function editorBridge(ipc:Transport,role:'shell'|'editor',pathForFile?:(file:unknown)=>string){
 let stamp:EditorStamp|null=null;const listeners=new Set<(packet:Notice)=>void>();
 const incoming=role==='editor'?'down':'up',outgoing=role==='editor'?'up':'down';
 ipc.on(EDITOR_CHANNEL.bound,(_event,value)=>{if(!isEditorStamp(value))return;stamp=Object.freeze({...value});for(const listener of listeners)listener({stamp,bound:true});});
 ipc.on(EDITOR_CHANNEL.unbound,(_event,value)=>{if(!stamp||!isEditorStamp(value)||value.surfaceId!==stamp.surfaceId||value.documentGeneration!==stamp.documentGeneration)return;const previous=stamp;stamp=null;for(const listener of listeners)listener({stamp:previous,unbound:true});});
 ipc.on(role==='editor'?EDITOR_CHANNEL.down:EDITOR_CHANNEL.shell,(_event,value)=>{if(!stamp||!isEditorPacket(incoming,value)||value.stamp.surfaceId!==stamp.surfaceId||value.stamp.documentGeneration!==stamp.documentGeneration)return;for(const listener of listeners)listener(value);});
 if(role==='shell')ipc.on(EDITOR_CHANNEL.snapshot,(_event,value:any)=>{
  if(!stamp||!isEditorStamp(value?.stamp)||value.stamp.surfaceId!==stamp.surfaceId||value.stamp.documentGeneration!==stamp.documentGeneration)return;
  if(value.image!==null&&(typeof value.image!=='string'||value.image.length>32*1024*1024||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value.image)))return;
  if(!Number.isSafeInteger(value.revision)||value.revision<0)return;
  for(const listener of listeners)listener({stamp,snapshot:value.image,revision:value.revision});
 });
 return Object.freeze({
  version:1,current:()=>stamp,
  post(message:unknown){const packet={stamp,message};if(!stamp||!isEditorPacket(outgoing,packet))return false;ipc.send(EDITOR_CHANNEL[outgoing],packet);return true;},
  /** `rounded`: the chat floats as a panel over a page (FloatingChat.tsx), drawn with rounded corners. */
  layout(bounds:unknown,occluded=false,revealImmediately=false,rounded=false,hoverOnly=false){if(role!=='shell'||!stamp)return false;ipc.send(EDITOR_CHANNEL.layout,{stamp,bounds,...(occluded?{occluded:true,...(revealImmediately?{revealImmediately:true}:{}),...(hoverOnly?{hoverOnly:true}:{})}:{}),...(rounded===true?{rounded:true}:{})});return true;},
  snapshotReady(revision:number){if(role!=='shell'||!stamp||!Number.isSafeInteger(revision)||revision<0)return false;ipc.send(EDITOR_CHANNEL.layout,{stamp,snapshotReady:revision});return true;},
  /** A dropped file attached by its own path (core keeps an original where it is). False: it has no path (pasted, made by the page), so the page reads it instead. */
  attachFile(file:unknown,botID:unknown):Promise<boolean>{
   if(role!=='editor'||!stamp||!pathForFile||typeof ipc.invoke!=='function'||typeof botID!=='string'||!botID||botID.length>160)return Promise.resolve(false);
   let path:unknown;try{path=pathForFile(file);}catch{return Promise.resolve(false);}
   if(typeof path!=='string'||!path.startsWith('/')||path.length>4096)return Promise.resolve(false);
   return ipc.invoke(EDITOR_CHANNEL.drop,{stamp,botID,path}).then(ok=>ok===true,()=>false);
  },
  async attachClipboardImage(name:string,bytes:ArrayBuffer,botID:string):Promise<void>{
   if(role!=='editor'||!stamp||typeof ipc.invoke!=='function')throw new Error('The chat is no longer available.');
   const answer=await ipc.invoke(EDITOR_CHANNEL.clipboardImage,{stamp,botID,name,bytes});
   if(answer!==true)throw new Error(typeof answer==='string'&&answer?answer:'Could not attach the pasted file.');
  },
  subscribe(listener:(packet:Notice)=>void){if(typeof listener!=='function')throw new TypeError('subscribe takes a function');listeners.add(listener);if(stamp)listener({stamp,bound:true});return()=>{listeners.delete(listener);};},
 });
}
