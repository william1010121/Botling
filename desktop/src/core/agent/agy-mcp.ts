import { tabMcpTools, type TabMcpTool } from "../app-tools/tab-tools";
// Built-in, loopback-only tool transport. No external plugin installation or credentials.
import { WAIT_TOOLS } from "../worker-core/wait";
import { agyUnnamedAction } from "./agy-acp-wire";
import { chartMcpNote, type ChartResources } from "../chart-skill";
import type { StreamItem } from './stream';
import { executableEnvironment } from '../process/executable';
import { agyWorkerRuntimeEnabled } from './agy-capabilities';
import { createServer, type Server } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { processTreeAdapter, type ManagedProcess } from '../process/tree';
import { writeFileAtomic } from '../durable/atomic';
import { ignore } from '../error-text';
import { HtmlPreviewOutput } from "../app-tools/html-preview";
import { isHtmlVisualTool } from "../../contract/html-render";
import { appTools, workerAppTools, type AppToolOptions } from '../app-tools/registry';
import { ARCHIVE_SEARCH_TOOL } from '../app-tools/archive-search';
import { isBotTool, type BotToolName } from '../bot-tools';
import { shippedHelperSha } from './agy-helper-trust';
import { extractBotlingToolName } from './agy-worker-policy';

export function verifyAgyFileHelper(path: string | undefined, workspace: string) {
  if(!path || !isAbsolute(path) || realpathSync(path)!==resolve(path))throw new Error('Canonical verified file helper path required.');
  const rel=relative(realpathSync(workspace),path);
  if(rel!=='..'&&!rel.startsWith('../')&&!isAbsolute(rel))throw new Error('ACP runtime and file helper must be provisioned outside the agent workspace.');
  if(createHash('sha256').update(readFileSync(path)).digest('hex')!==shippedHelperSha())throw new Error('File helper hash mismatch; nothing executed.');
}
type Args = Record<string, unknown>;
export interface AgyTool { name: string; description: string; inputSchema: Args }
const schema = (properties: Args, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const text = { type: 'string' };
export const AGY_OUTPUT_CAP = 30_000;
/** Keep head and tail of an oversized output; the marker says how much was dropped and how to narrow. */
export function capHeadTail(output: string, cap = AGY_OUTPUT_CAP, omitted = Math.max(0, output.length - cap)): string {
  if (output.length <= cap && !omitted) return output;
  const half = Math.floor(cap / 2);
  const dropped = omitted || output.length - cap;
  return output.slice(0, half) + `\n[... ${dropped} characters omitted. Narrow the command: grep with excludes like --exclude-dir={.venv,node_modules,.git}, head/tail, or wc to count first ...]\n` + output.slice(output.length - half);
}
/** Line-based read: offset is 1-based, limit is a line count; always bounded by AGY_OUTPUT_CAP. */
export function sliceFileText(text: string, offset?: number, limit?: number, cap = AGY_OUTPUT_CAP): string {
  const ranged = offset !== undefined || limit !== undefined;
  if (!ranged && text.length <= cap) return text;
  const lines = text.split('\n'), total = text.endsWith('\n') ? lines.length - 1 : lines.length;
  const start = (offset ?? 1) - 1, end = limit === undefined ? total : Math.min(total, start + limit);
  let out = lines.slice(start, end).map(l => l + '\n').join('');
  if (!ranged || out.length > cap) {
    let shown = out;
    if (out.length > cap) { shown = out.slice(0, cap); shown = shown.slice(0, shown.lastIndexOf('\n') + 1) || shown; }
    const n = shown.split('\n').length - 1 || 1, last = start + n;
    return shown + `[Truncated: showing lines ${start + 1}-${last} of ${total}. Use offset and limit to read other parts.]`;
  }
  return out + (end < total || start > 0 ? `[Showing lines ${start + 1}-${end} of ${total}.]` : '');
}
function readRange(args: Args): {offset?: number; limit?: number} {
  const pick = (k: string) => { const v = args[k]; if (v === undefined) return undefined; if (!Number.isInteger(v) || (v as number) < 1) throw new Error(`${k} must be a positive integer.`); return v as number; };
  return {offset: pick('offset'), limit: pick('limit')};
}
export const AGY_LOCAL_TOOLS: AgyTool[] = [
  { name:'read_file', description:`Read a UTF-8 file inside this workspace. Output is capped at ${AGY_OUTPUT_CAP} characters; for big files pass offset (1-based first line) and limit (number of lines) instead of using cat.`, inputSchema:schema({path:text,offset:{type:'integer',minimum:1,description:'1-based line number to start at.'},limit:{type:'integer',minimum:1,description:'Maximum number of lines to return.'}},['path']) },
  { name:'write_file', description:'Write exact UTF-8 contents to a workspace file. Requires approval unless Full permission is active.', inputSchema:schema({path:text,content:text},['path','content']) },
  { name:'run_command', description:'Run a shell command in this workspace. It waits up to 120 seconds (less for a worker whose model has a short cache window); '
    + 'a command still running then keeps running in the background and the result names a status file to cat for its output and exit. '
    + 'Requires approval unless Full permission is active. Stop cancels its process group.', inputSchema:schema({command:text},['command']) },
];
/** run_command's soft wait with no worker cache window: past it a command keeps running in the background. */
export const AGY_COMMAND_WAIT_MS = 120_000;
const AGY_COMMAND_WAIT_MIN_MS = 10_000;
/**
 * How long run_command waits before it answers "still running in background" (user decision 2026-12-20): 120 s, or for a worker
 * whose model has a cache window (contract/worker-cache-window.ts), 10 s under it so its next tool call comes while the cache is
 * warm; never under 10 s. A missing or corrupt window: 120 s.
 */
export function agyCommandWaitMs(windowMs: number | null | undefined): number {
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) return AGY_COMMAND_WAIT_MS;
  return Math.max(AGY_COMMAND_WAIT_MIN_MS, Math.min(AGY_COMMAND_WAIT_MS, windowMs - 10_000));
}
/** A command hurried by waiting words still gets this long from its start, so a short one answers with its own output. Mutable for tests only. */
export const agyCommandYield = { graceMs: 2_000, beatMs: 5_000 };
/** A command run_command left running in the background: its status file, rewritten (head and tail of its output) as it goes. */
export interface AgyCommandResult { exitCode: number | null; output: string; running?: true; job?: string; pid?: number; statusFile?: string }
/** A background command: still running, and (ended, not yet told to the model) how it ended. */
export interface AgyRunningCommand { command: string; since: number; pid: number; file?: string }
export interface AgyEndedCommand { command: string; code: number | null; statusFile?: string }
export interface AgyBackgroundCommands { running(): AgyRunningCommand[]; takeEnded(): AgyEndedCommand[]; onEnd(listener: () => void): void }
export const AGY_WAIT_WHILE_RUNNING = 'A command of yours is still running in the background, and app_wait would end this run and stop it. Nothing is waiting: end your turn instead, and the app tells you when the command ends. Or, if you no longer need it, stop it first (run_command `kill -- -<pid>`, its pid is in that command\'s result) and then call app_wait.';
export const AGY_APP_TOOLS: AgyTool[] = appTools('agy');
export const AGY_AUTO_ALLOWED_TOOLS = new Set(['app_handoff','app_send_message','app_task_checkpoint','app_cancel_task','app_reconcile_report']);
const canonical = (v: any): string => v && typeof v === 'object' ? Array.isArray(v) ? '['+v.map(canonical).join(',')+']' : '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}' : JSON.stringify(v);

// ACP 1.4.3 can supply filePath even though tools/list advertises path.
// Normalize the explicit alias identically for approval and execution; never
// choose between conflicting paths or infer a destination from file contents.
function normalizeFileArgs(name: string, args: Args): Args {
  if (name !== 'read_file' && name !== 'write_file') return args;
  if (!Object.prototype.hasOwnProperty.call(args, 'filePath')) return args;
  if (typeof args.filePath !== 'string' || !args.filePath.trim()) throw new Error('Path required.');
  if (Object.prototype.hasOwnProperty.call(args, 'path') && args.path !== args.filePath) throw new Error('Conflicting path and filePath. Nothing executed.');
  const {filePath, ...rest} = args;
  return {...rest, path:filePath};
}

/** ACP 1.5.x attaches this UI metadata to a call's rawInput and strips it before tools/call. */
const CALL_META = ['toolSummary', 'toolAction'];
/** The local tools under the names every engine's permission rules use (permission-rules.ts). */
const RULE_NAMES: Partial<Record<string, string>> = { run_command: 'Bash', write_file: 'Write', read_file: 'Read' };

/** Recognize reserved requests before the generic file and component routes. */
export function agyChartSelector(tool: string, args: Args): string | undefined {
  const values = tool === "read_file" ? [args.path, args.filePath] : tool === "app_component_usage" ? [args.name] : [];
  return values.find((value): value is string => typeof value === "string" &&
    (/^chart:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:/i.test(value) ||
      /^chart:(?:recipe|fixture):a\d{3}(?::[a-z0-9-]+)?$/.test(value)));
}

export class AgyMcpBridge {
  private server?: Server;
  private token = randomUUID();
  private grants = new Map<string, number[]>();
  private fileProcesses = new Set<ChildProcess>();
  private commands = new Set<ManagedProcess>();
  /** Status files of backgrounded commands: a folder of the bridge's own that its sandboxed commands cannot write. */
  private jobs: string | undefined;
  private readonly commandWaitMs: number;
  /** A worker's bridge closes with its run, so its report waits for its commands (agy-workers.ts); a coordinator's outlives its turns. */
  private readonly worker: boolean;
  private stopped = false;
  private epoch = 0;
  private pendingApprovals = new Map<string, (allow: boolean) => void>();
  private fullTurn = false;
  private chart?: { tool: string; prefix: string; resources: ChartResources };
  private scratch: string | undefined;
  readonly tools: AgyTool[];
  private base: string;
  private extra: { raw: string; real: string }[];
  private rootIdentity: string[];
  private protectedIdentity: string[];
  constructor(
    private cwd: string, private protectedPath: string, private delegate?: (name: string, args: Args) => Promise<unknown>,
    private processStarted?: (pid:number)=>void, private helperPath?: string, private fullPermissionActive: () => boolean = () => false,
    private onToolEvent?: (item: StreamItem) => void, extraRoots: string[] = [], private notify?: (args: Args) => unknown,
    private browser?: (name: BotToolName, args: Args) => Promise<unknown>, private routines?: (args: Args) => unknown,
    appToolOptions: AppToolOptions = {}, extraTools: readonly TabMcpTool[] = [], isWorker = false, commandWaitMs?: number,
    private wait?: (args: Args, ask?: boolean, tool?: "app_progress") => Promise<unknown>,
    /** More environment for its commands: a worker's mark (process/leftovers.ts). */
    private commandEnv: Record<string, string> = {},
  ) {
    this.worker = isWorker;
    // Already resolved by the caller (agyCommandWaitMs); a bad value keeps the plain wait, and it never exceeds it.
    this.commandWaitMs = typeof commandWaitMs === 'number' && Number.isFinite(commandWaitMs) && commandWaitMs > 0
      ? Math.min(commandWaitMs, AGY_COMMAND_WAIT_MS) : AGY_COMMAND_WAIT_MS;
    // The project's .bot when the session starts in an app worktree (the same extra folder Claude and Codex get).
    this.extra = extraRoots.flatMap(dir => { try { return [{ raw: resolve(dir), real: realpathSync(dir) }]; } catch { return []; } });
    // Worker transport is deliberately unavailable until live isolation/recovery validation.
    const baseTools = delegate && agyWorkerRuntimeEnabled()
      ? appTools('agy', appToolOptions)
      : notify ? [...AGY_LOCAL_TOOLS, ...workerAppTools('agy').filter(tool => wait || !WAIT_TOOLS.has(tool.name))] : AGY_LOCAL_TOOLS;
    // Direct mode (no app workers): the chart tools and app_archive_search, answered by the bot like the others.
    const directVisualTool = !isWorker && browser && baseTools === AGY_LOCAL_TOOLS
      ? AGY_APP_TOOLS.filter(tool => isHtmlVisualTool(tool.name) || tool.name === ARCHIVE_SEARCH_TOOL) : [];
    this.tools = [...baseTools, ...directVisualTool, ...tabMcpTools(extraTools, isWorker)];
    this.base = realpathSync(cwd);
    const root = statSync(this.base, {bigint:true}), profile = statSync(protectedPath, {bigint:true});
    this.rootIdentity = [String(root.dev), String(root.ino)];
    this.protectedIdentity = [String(profile.dev), String(profile.ino)];
  }
  /** Called only from an explicit allow-once answer to ACP's matching tool card. */
  grant(title: string, args: Args) {
    if (this.stopped) return;
    const name = extractBotlingToolName(title);
    const tool = this.tools.find(t=>t.name===name);
    if (!tool) return;
    const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    const stripMeta = (input: Args): Args => {
      let cleaned: Args | undefined;
      for (const meta of CALL_META) {
        if (meta in input && !(meta in props)) { cleaned ??= { ...input }; delete cleaned[meta]; }
      }
      return cleaned ?? input;
    };
    args = stripMeta(args);
    const nested = args.arguments;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      let actual: Args;
      try { actual = normalizeFileArgs(name, stripMeta(nested as Args)); args = normalizeFileArgs(name, args); } catch { return; }
      if (Object.keys(actual).some(key => key in args && canonical(args[key]) !== canonical(actual[key]))) return;
      args = actual;
    }
    try { args = normalizeFileArgs(name, args); } catch { return; }
    const key = name+':'+canonical(args), list = this.grants.get(key) ?? [];
    list.push(Date.now()+60_000); this.grants.set(key,list);
  }
  /**
   * The name "Always allow" rules know a call of this bridge by, as the other engines name theirs; its input fields are the ones
   * `ruleMatches` reads. undefined (asked each time): not a tool here, a check command (app_wait, app_progress), or arguments
   * other than the tool's own ones as listed, which could run something else than a rule read (`filePath`, a nested `arguments`).
   */
  ruleTool(name: string, args: Args): string | undefined {
    const tool = this.tools.find(t => t.name === name);
    if (!tool || WAIT_TOOLS.has(name)) return undefined;
    const { properties = {}, required = [] } = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    if (Object.keys(args).some(key => !Object.hasOwn(properties, key) && !CALL_META.includes(key)) || required.some(key => !Object.hasOwn(args, key))) return undefined;
    return RULE_NAMES[name] ?? `mcp__botling__${name}`;
  }
  answer(requestId: string, allow: boolean) {
    const resolve = this.pendingApprovals.get(requestId);
    if (!resolve) return false;
    this.pendingApprovals.delete(requestId);
    resolve(allow && !this.stopped);
    return true;
  }
  private requestApproval(name: string, args: Args): Promise<boolean> {
    if (!this.onToolEvent) return Promise.resolve(false);
    const requestId = `agy-mcp:${randomUUID()}`;
    return new Promise(resolve => {
      this.pendingApprovals.set(requestId, resolve);
      const rule = this.ruleTool(name, args);
      this.onToolEvent!({kind:'permission',requestId,tool:rule ?? agyUnnamedAction(name),summary:`botling_${name}\n${JSON.stringify(args)}`,input:args,...(rule ? {} : {noAlways:true})});
    });
  }
  /** Words to add to a tool result of the turn under way (`AgyAcpHead.offerInsert`); none: undefined. */
  attach?: () => string | undefined;
  /** Whether words wait for a tool result (`AgyAcpHead`): a command then does not sit out its soft wait. */
  wordsWaiting?: () => boolean;
  private hurries = new Set<() => void>();
  /** A worker's backgrounded commands, by job: at work, and ended without the model having read so. */
  private running = new Map<string, AgyRunningCommand>();
  private ended = new Map<string, AgyEndedCommand>();
  onCommandEnd?: () => void;
  backgroundRunning() { return [...this.running.values()]; }
  takeEnded() { const all = [...this.ended.values()]; this.ended.clear(); return all; }
  /** Words arrived: each waiting command answers now (it keeps running), so they ride on its result. */
  hurryCommands() { for (const hurry of [...this.hurries]) hurry(); }
  private calls = 0;
  /** A tool call is at work (its result, when it comes, carries any offered words). */
  get busy() { return this.calls > 0; }
  beginTurn() { this.revoke(); if (!this.stopped) this.fullTurn = true; }

  chartPrompt(resources: ChartResources): { instruction: string; activate(): void } | undefined {
    const tool = this.tools.some(tool => tool.name === "read_file") ? "read_file" : "app_component_usage";
    if (!this.tools.some(entry => entry.name === tool)) return undefined;
    const key = tool === "read_file" ? "path" : "name";
    const prefix = `chart:${randomUUID()}:`;
    return {
      instruction: chartMcpNote(tool, key, prefix),
      activate: () => { if (this.fullTurn && !this.stopped) this.chart = { tool, prefix, resources }; },
    };
  }

  /** undefined leaves ordinary tool handling alone; null is a refused chart request. */
  private chartSelection(tool: string, args: Args): string | null | undefined {
    // Check both spellings before normalization so a conflicting selector stays on the chart route.
    const value = agyChartSelector(tool, args);
    if (value === undefined) return undefined;
    try { args = normalizeFileArgs(tool, args); } catch { return null; }
    const active = this.chart;
    const key = tool === "read_file" ? "path" : "name";
    if (!active || active.tool !== tool || !value.startsWith(active.prefix) || Object.keys(args).length !== 1 || args[key] !== value) return null;
    const selection = value.slice(active.prefix.length);
    return active.resources.has(selection) ? selection : null;
  }

  chartPermission(tool: string, args: Args): boolean | undefined {
    const { toolSummary: _summary, toolAction: _action, arguments: wrapped, ...clean } = args;
    const direct = this.chartSelection(tool, clean);
    if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped)) {
      return direct === undefined ? undefined : wrapped === undefined && direct !== null;
    }
    const nested = this.chartSelection(tool, wrapped as Args);
    if (direct === undefined && nested === undefined) return undefined;
    const result = Object.keys(clean).length === 0 ? nested : null;
    return result === undefined ? undefined : result !== null;
  }
  revoke() {
    this.chart = undefined;
    this.fullTurn = false; this.grants.clear(); this.epoch++;
    for (const [requestId, resolve] of this.pendingApprovals) {
      this.pendingApprovals.delete(requestId);
      this.onToolEvent?.({kind:'permissionCancelled',requestId});
      resolve(false);
    }
  }
  async start() {
    if (this.stopped) throw new Error('Tool bridge closed.');
    this.server=createServer(async(req,res)=>{
      if (req.url!==`/${this.token}` || req.method!=='POST' || req.headers.origin) { res.writeHead(403).end(); return; }
      const requestEpoch = this.epoch;
      // Decoded whole: a character cut between two chunks must not become U+FFFD.
      const chunks:Buffer[]=[];let bytes=0;
      for await(const chunk of req) { bytes+=chunk.length; if(bytes>4*1024*1024){res.writeHead(413).end();return;} chunks.push(chunk); }
      let request:{id?:unknown;method:string;params?:Args};try{request=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{res.writeHead(400).end();return;}
      res.setHeader('Content-Type','application/json');
      if(request.id===undefined){res.writeHead(202).end();return;}
      if (this.stopped || requestEpoch !== this.epoch) { res.writeHead(409).end(); return; }
      try { const result=await this.rpc(request.method,request.params??{});res.end(JSON.stringify({jsonrpc:'2.0',id:request.id,result})); }
      catch(error){res.end(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32602,message:(error as Error).message}}));}
    });
    await new Promise<void>((resolve,reject)=>{this.server!.once('error',reject);this.server!.listen(0,'127.0.0.1',resolve);});
    const address=this.server.address();if(!address||typeof address==='string')throw new Error('Tool bridge unavailable.');
    return {type:'http',name:'botling',url:`http://127.0.0.1:${address.port}/${this.token}`,headers:[]};
  }
  private async rpc(method:string,params:Args) {
    if(method==='initialize')return {protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'botling',version:'1'}};
    if(method==='ping')return {};
    if(method==='tools/list')return {tools:this.tools};
    if(method!=='tools/call')throw new Error('Unsupported MCP method.');
    const name=String(params.name),args=(params.arguments??{}) as Args;
    // These cards describe the operation this bridge actually executes. ACP's
    // mirrored tool updates can attribute a previous tool's error to this call.
    const id = `botling-mcp:${randomUUID()}`;
    const observed = this.onToolEvent && !agyChartSelector(name, args) && AGY_LOCAL_TOOLS.some(tool => tool.name === name);
    if (observed) {
      this.onToolEvent!({kind:'textBlock'});
      this.onToolEvent!({kind:'toolUse',id,tool:'other',title:`botling_${name}`,detail:JSON.stringify(args),input:args,parent:null});
    }
    let output: string, failed: boolean;
    let image: { type: "image"; data: string; mimeType: "image/png" } | undefined;
    this.calls++;
    try {
      const result = await this.invoke(name, args);
      failed = name === "run_command" && (result as AgyCommandResult).exitCode !== 0 && (result as AgyCommandResult).running !== true;
      output = typeof result === "string" ? result : JSON.stringify(result);
      if (result instanceof HtmlPreviewOutput) image = { type: "image", data: result.png.toString("base64"), mimeType: "image/png" };
    }
    catch(error){failed=true;output=(error as Error).message;}
    finally{this.calls--;}
    if (observed) this.onToolEvent!({kind:'toolResult',id,output,failed,parent:null,launch:null});
    const extra = this.stopped ? undefined : this.attach?.();
    return {isError:failed,content:[{type:'text',text:output},...(image ? [image] : []),...(extra ? [{type:'text',text:extra}] : [])]};
  }
  /** Exact grants by default; local tools alone may use this head's negotiated active-turn capability. */
  async invoke(name:string,args:Args):Promise<unknown> {
    if(this.stopped)throw new Error('Tool bridge closed.');
    const tool=this.tools.find(t=>t.name===name);if(!tool)throw new Error('Unsupported tool.');
    const chart = this.chartSelection(name, args);
    if (chart !== undefined) {
      if (chart === null || !this.chart) throw new Error("Chart recipe or fixture unavailable for this request.");
      return this.chart.resources.read(chart);
    }
    args = normalizeFileArgs(name, args);
    const key=name+':'+canonical(args),grants=(this.grants.get(key)??[]).filter(deadline=>deadline>Date.now());
    const full = AGY_LOCAL_TOOLS.some(t=>t.name===name) && this.fullTurn && this.fullPermissionActive();
    // Coordination tools only dispatch/steer/cancel app-managed workers and never grant file or command
    // permission (workers' own tool calls keep their normal approval flow), so they need no user card.
    // A worker's note to its owner: grants no file or command permission, so it needs no user card.
    // The Note tools (a worker's bridge lists only the read ones; the caller is told by the head): app state only.
    if (isBotTool(name)) {
      if (!this.browser) throw new Error('That tool is not available here.');
      return this.browser(name, args);
    }
    // This bot's schedules (bot.ts `routinesTool`): app state, no file or command permission, so no user card.
    if (name === 'app_routines') {
      if (!this.routines) throw new Error('Routine storage is unavailable for this session. Open this bot in Botling and retry; do not write cron or schedule state as a workaround.');
      return this.routines(args);
    }
    if (name === 'app_notify_owner') {
      if (!this.notify) throw new Error('Only an app-managed worker can use app_notify_owner.');
      return this.notify(args);
    }
    if (WAIT_TOOLS.has(name)) {
      if (!this.wait) throw new Error(`Only an app-managed worker can use ${name}.`);
      const waits = name === 'app_wait';
      // The run would end, and a command of its own with it: checked again after the approval.
      const busy = () => { if (waits && this.running.size) throw new Error(AGY_WAIT_WHILE_RUNNING); };
      busy();
      // Its check is a command the app will run: the same approval as run_command (a grant, or a turn with full permission).
      // app_progress with no command runs nothing.
      if (!waits && !args.command) return this.wait(args, false, 'app_progress');
      if (grants.length) { grants.shift(); this.grants.set(key,grants); }
      else if (!(this.fullTurn && this.fullPermissionActive()) && (!(await this.requestApproval(name,args)) || this.stopped)) throw new Error(waits ? 'The user did not approve the check command. Nothing is waiting.' : 'The user did not approve the progress command. Nothing changed.');
      busy();
      return waits ? this.wait(args) : this.wait(args, false, 'app_progress');
    }
    if (AGY_AUTO_ALLOWED_TOOLS.has(name)) {
      if(!agyWorkerRuntimeEnabled() || !this.delegate)throw new Error('Workers unavailable.');
      if(name==='app_handoff' && args.engine!==undefined && !['agy','codex','claude'].includes(String(args.engine)))throw new Error('Cross-engine workers unavailable.');
      return this.delegate(name,args);
    }
    if (!full && !grants.length && AGY_APP_TOOLS.some(tool=>tool.name===name)) {
      const approved = await this.requestApproval(name,args);
      if (!approved || this.stopped) throw new Error('The user did not approve this app action. Nothing executed.');
      this.grant(`botling_${name}`,args);
      return this.invoke(name,args);
    }
    if(!full && !grants.length)throw new Error('No matching single-action user approval. Nothing executed.');
    grants.shift();this.grants.set(key,grants);
    const epoch=this.epoch;
    if(name==='run_command') {
      if(typeof args.command!=='string'||!args.command.trim())throw new Error('Command required.');
      return this.command(args.command, full);
    }
    if(name==='read_file'||name==='write_file') {
      if(typeof args.path!=='string'||!args.path.trim())throw new Error('Path required.');
      if(full) {
        // Explicit full permission: ordinary OS paths (including symlinks/outside workspace).
        // Synchronous bounded operations cannot outlive revocation between event-loop turns.
        const path = resolve(this.base, args.path);
        if(name==='write_file') {
          if(typeof args.content!=='string'||Buffer.byteLength(args.content,'utf8')>2_000_000)throw new Error('File content required (maximum 2 MB).');
          try { if(!statSync(path).isFile())throw new Error('Regular file required.'); } catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
          writeFileSync(path,args.content,'utf8'); return 'File written.';
        }
        const stat=statSync(path); if(!stat.isFile()||stat.size>2_000_000)throw new Error('Regular file required (maximum 2 MB).');
        const {offset,limit}=readRange(args);return sliceFileText(readFileSync(path,'utf8'),offset,limit);
      }
      const target=resolve(this.base,args.path);
      const under=(root:string)=>{const r=relative(root,target);return !!r&&r!=='..'&&!r.startsWith('../')&&!isAbsolute(r);};
      const extra=under(this.base)?undefined:this.extra.find(dir=>under(dir.raw)||under(dir.real));
      const base=extra?extra.real:this.base;
      if(!extra&&!under(this.base))throw new Error('Path is outside the workspace.');
      const rel=relative(base,under(base)?target:resolve(extra!.real,relative(extra!.raw,target)));
      const rootStat=statSync(base,{bigint:true}), rootIdentity=base===this.base?this.rootIdentity:[String(rootStat.dev),String(rootStat.ino)];
      const protectedRel=relative(base,resolve(this.protectedPath));
      if(rel===protectedRel||rel.startsWith(protectedRel+'/'))throw new Error('Protected ACP state.');
      if(this.stopped||epoch!==this.epoch)throw new Error('Tool cancelled.');
      if(name==='write_file'&&(typeof args.content!=='string'||Buffer.byteLength(args.content,'utf8')>2_000_000))throw new Error('File content required (maximum 2 MB).');
      const rangeArgs=name==='read_file'?readRange(args):undefined;
      verifyAgyFileHelper(this.helperPath, base);
      // openat walks anchored directory FDs, rejects every symlink and never truncates before fstat.
      const output = await new Promise<string>((resolve,reject)=>{
        const child=execFile(this.helperPath!,[name==='read_file'?'read':'write',base,...rootIdentity,...this.protectedIdentity,rel],{timeout:10_000,maxBuffer:2_100_000},(error,stdout)=>{this.fileProcesses.delete(child);error?reject(new Error('Workspace file access refused.')):resolve(stdout);});
        this.fileProcesses.add(child);
        child.stdin?.on("error",()=>{});
        child.stdin?.end(name==='write_file'?args.content as string:undefined);
      });
      return name==='write_file'?'File written.':sliceFileText(output,rangeArgs?.offset,rangeArgs?.limit);
    }
    if(!agyWorkerRuntimeEnabled() || !this.delegate)throw new Error('Workers unavailable.');
    if(name==='app_handoff' && args.engine!==undefined && !['agy','codex','claude'].includes(String(args.engine)))throw new Error('Cross-engine workers unavailable.');
    return this.delegate(name,args);
  }
  private commandEnvironment():Record<string,string> {
    const inherited:Record<string,string>={};for(const key of ['HOME','PATH','USER','TMPDIR','LANG'])if(process.env[key])inherited[key]=process.env[key]!;
    return {...executableEnvironment(inherited),...this.commandEnv};
  }
  private command(command:string, full = false):Promise<AgyCommandResult> {
    const env = this.commandEnvironment();
    if(process.platform!=='darwin')return Promise.reject(new Error('Verified macOS command containment is required.'));
    this.scratch??=realpathSync(mkdtempSync(join(tmpdir(),'botling-agy-command-')));
    env.TMPDIR=this.scratch;
    // Default keeps exact approval and containment. Only explicit negotiated Full permission removes this sandbox.
    const quoted=(path:string)=>JSON.stringify(path);
    const cwd=realpathSync(this.cwd),profile=realpathSync(this.protectedPath);
    const sandbox=`(version 1) (allow default)
      (deny file-write*)
      (allow file-write* (subpath ${quoted(cwd)}) (subpath ${quoted(this.scratch)}) (literal "/dev/null") (literal "/dev/tty"))
      (deny file-read* (subpath ${quoted(realpathSync(homedir()))}))
      (allow file-read* (subpath ${quoted(cwd)}) (subpath ${quoted(this.scratch)}))
      (deny file-read* file-write* (subpath ${quoted(profile)}))`;
    const child=processTreeAdapter().spawn(full ? '/bin/sh' : '/usr/bin/sandbox-exec',full ? ['-c',command] : ['-p',sandbox,'/bin/sh','-c',command],{cwd,env});this.commands.add(child);
    child.child.stdin.end(); // nobody types into it: a command that reads stdin gets its end at once
    try{if(child.pid>0)this.processStarted?.(child.pid);}catch(error){void child.terminate({graceMs:500});return Promise.reject(error);}
    const started=Date.now();
    return new Promise(resolve=>{
      // Bounded memory: first half of the cap, a rolling tail, and a count of what fell between.
      const half=Math.floor(AGY_OUTPUT_CAP/2);let head='',tail='',dropped=0,ended=false;
      let job:{id:string;file:string;timer?:ReturnType<typeof setTimeout>;beat?:ReturnType<typeof setInterval>}|undefined;
      const result=()=>capHeadTail(head+tail,AGY_OUTPUT_CAP,dropped);
      const status=(code:number|null|'running')=>`status: ${code==='running'?'running':`exited ${code===null?'(no exit code)':code}`}\npid: ${child.pid}\n`
        +`elapsed: ${Math.round((Date.now()-started)/1000)}s\ncommand: ${JSON.stringify(command).slice(0,500)}\n--- output (head and tail) ---\n${result()}`;
      // Rewritten whole, at most every half second while running: staged exclusively and renamed over the last (never follows a link).
      const writeStatus=(code:number|null|'running')=>{
        const jobs=this.jobs;if(!job||!jobs)return;
        try{writeFileAtomic(job.file,status(code),()=>{if(this.jobs!==jobs)throw new Error('Command status folder closed.');});}
        catch(error){ignore('agy-mcp: command status file',error);}
      };
      const capture=(s:string)=>{
        if(head.length<half){const take=half-head.length;head+=s.slice(0,take);s=s.slice(take);}tail+=s;if(tail.length>half){dropped+=tail.length-half;tail=tail.slice(-half);}
        if(job&&!job.timer)job.timer=setTimeout(()=>{if(job)job.timer=undefined;if(!ended)writeStatus('running');},500);
      };
      // Each stream decodes on its own, across its chunks.
      child.child.stdout.setEncoding('utf8');child.child.stderr.setEncoding('utf8');
      child.child.stdout.on('data',capture);child.child.stderr.on('data',capture);
      // Soft wait: past it the command keeps running (Stop and close still end it); the call answers now with where to look.
      // Words waiting (hurry) end the wait early, the same way.
      const background=()=>{
        this.hurries.delete(hurry);
        if(ended)return;
        const id=randomUUID();
        try{this.jobs??=realpathSync.native(mkdtempSync(join(tmpdir(),'botling-agy-jobs-')));}catch(error){ignore('agy-mcp: command status folder',error);}
        job={id,file:this.jobs?join(this.jobs,`${id}.txt`):''};writeStatus('running');
        if(this.worker)this.running.set(id,{command,since:started,pid:child.pid,...(job.file?{file:job.file}:{})});
        // A silent command's status file still says how long it has run.
        job.beat=setInterval(()=>writeStatus('running'),agyCommandYield.beatMs);
        const secs=Math.round((Date.now()-started)/1000);
        const look=job.file&&existsSync(job.file)
          ? `Its output and exit code go to ${job.file}; check it with run_command \`cat '${job.file}'\` (first line "status: running" until it ends, then "status: exited <code>").`
          : 'Its status file could not be written; check for its effects instead.';
        resolve({exitCode:null,running:true,job:id,pid:child.pid,...(job.file?{statusFile:job.file}:{}),
          output:`Command still running in background after ${secs}s (job ${id}, pid ${child.pid}); it was not stopped. ${look} `
            +(this.worker ? 'You need not wait or poll for it: you may end your turn, and the app then holds your report (up to about 50 minutes) and tells you when the command ends (past your prompt cache window, if one is set, the result goes to your owner instead). ' : 'Do other work meanwhile; ')
            +`Stop cancels it.\n--- output so far (head and tail) ---\n${result()}`});
      };
      let timer=setTimeout(background,this.commandWaitMs);
      const hurry=()=>{this.hurries.delete(hurry);clearTimeout(timer);timer=setTimeout(background,Math.max(0,started+agyCommandYield.graceMs-Date.now()));};
      this.hurries.add(hurry);
      if(this.wordsWaiting?.())hurry();
      const finish=(code:number|null)=>{if(ended)return;ended=true;clearTimeout(timer);this.hurries.delete(hurry);if(job?.timer)clearTimeout(job.timer);if(job?.beat)clearInterval(job.beat);
        void child.terminate({graceMs:500}).finally(()=>{this.commands.delete(child);writeStatus(code);
          if(job&&this.running.delete(job.id)){this.ended.set(job.id,{command,code,...(job.file?{statusFile:job.file}:{})});this.onCommandEnd?.();}
          resolve({exitCode:code,output:result()});});};
      child.child.once('error',()=>finish(null));child.child.once('close',finish);
    });
  }
  async cancel() { this.revoke();await Promise.all([...this.fileProcesses].map(child=>new Promise<void>(resolve=>{child.once("close",()=>resolve());child.kill("SIGKILL");})));await Promise.all([...this.commands].map(c=>c.terminate({graceMs:500}))); }
  async close() {
    this.stopped=true;await this.cancel();this.server?.closeAllConnections();
    await new Promise<void>(resolve=>{if(!this.server)return resolve();this.server.close(()=>resolve());});if(this.scratch){rmSync(this.scratch,{recursive:true,force:true});this.scratch=undefined;}
    if(this.jobs){rmSync(this.jobs,{recursive:true,force:true});this.jobs=undefined;}
  }
}
