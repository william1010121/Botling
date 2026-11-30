// Review probes for bot/agy-worker-full (L-010): branches the implementer's agy-worker-full.test.ts leaves open.
// - A real head config has no `worker` field at all (head.ts never sets it): it still gets finish only, in Full and on any
//   model, so the head can never pick up native read/web/image or native write tools.
// - A worker in Full permission gets the full native tool set (including create_file/edit_file) on any model; in approval
//   mode it gets finish only.
import {afterEach,expect,it} from 'vitest';
import {AgyAcpProtocol} from '../../src/core/agent/agy-acp-protocol';
import {ACP_TOOLS} from '../../src/core/agent/agy-acp-wire';
import {agyWorkerEnabledTools} from '../../src/core/agent/agy-worker-policy';
import type {AgyConfig} from '../../src/core/agent/agy';

const clients:AgyAcpProtocol[]=[];
afterEach(()=>{clients.splice(0).forEach(c=>c.close());});
const tick=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};

/** The enabledTools a protocol sends on session/new for this config (no process is started). */
async function enabledToolsOf(extra:Partial<AgyConfig>){
 const frames:any[]=[];
 const client=new AgyAcpProtocol({command:'never-launched',cwd:'/owned',sessionId:'s',resume:false,...extra},m=>frames.push(m),()=>{},()=>{});clients.push(client);
 void client.send('task','u').catch(()=>{});
 client.receive({jsonrpc:'2.0',id:frames.findLast(f=>f.method&&f.id).id,result:{protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'}}});await tick();
 return frames.findLast(f=>f.method==='session/new').params._meta.antigravity.enabledTools as string[];
}

it('review probe: a head config without a worker field gets finish only, in Full and on any model',async()=>{
 expect(await enabledToolsOf({bypassPermissions:true})).toEqual(ACP_TOOLS);
 expect(await enabledToolsOf({bypassPermissions:true,model:'claude-opus-4-6-thinking'})).toEqual(ACP_TOOLS);
 expect(await enabledToolsOf({bypassPermissions:true,model:'gemini-3-pro'})).toEqual(ACP_TOOLS);
 expect(ACP_TOOLS).toEqual(['finish']);
});

it('review probe: a worker in Full permission gets native write tools on any model; approval mode keeps finish only',async()=>{
 const opus=await enabledToolsOf({worker:true,bypassPermissions:true,model:'claude-opus-4-6-thinking'});
 expect(opus).toEqual(agyWorkerEnabledTools({full:true}));
 expect(opus).toContain('create_file');expect(opus).toContain('edit_file');
 const gemini=await enabledToolsOf({worker:true,bypassPermissions:true,model:'gemini-3-pro'});
 expect(gemini).toEqual(agyWorkerEnabledTools({full:true}));
 expect(gemini).toContain('create_file');expect(gemini).toContain('edit_file');
 // Approval mode: finish only.
 expect(await enabledToolsOf({worker:true,bypassPermissions:false,model:'claude-opus-4-6-thinking'})).toEqual(ACP_TOOLS);
});
