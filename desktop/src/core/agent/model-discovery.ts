import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnvironment } from './runner';
import { resolveExecutable } from '../process/executable';
import { processTreeAdapter } from '../process/tree';
import { agySpawnArgs, isAgy15Command, isSupportedAcpServer } from './agy-worker-policy';
import { ndjsonLines } from './ndjson';
import { JsonRpcError, JsonRpcPeer, stdioTransport } from './jsonrpc-peer';
import type { ModelDiscovery, ModelEngine, DiscoveredModel } from '../../contract/model-discovery';
import { EFFORT_LEVELS } from '../../contract/efforts';

type Obj = Record<string, any>;
// Discovery replies are a model catalog; a line past 2 MB is not one.
const MAX_LINE_BYTES = 2 * 1024 * 1024;
export const MODEL_SOURCES = { claude: 'Claude Code initialization', codex: 'Codex app-server model/list', agy: 'Antigravity ACP session/new' };
export const discoveryFailure = (engine: ModelEngine, status: ModelDiscovery['status'], message: string): ModelDiscovery => ({ status, models: [], source: MODEL_SOURCES[engine], message });
const validId = (id: unknown): id is string => typeof id === 'string' && id.length <= 200 && /^(?!-)[A-Za-z0-9_.:/-]+$/.test(id);
export function normalizeModels(engine: ModelEngine, values: unknown, defaultId?: string): DiscoveredModel[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  return values.flatMap((m: any): DiscoveredModel[] => {
    if (!m || m.hidden === true) return [];
    const id = engine === 'claude' ? m.value : engine === 'agy' ? m.modelId : (m.model ?? m.id);
    if (!validId(id) || seen.has(id)) return [];
    seen.add(id);
    const effort = engine === 'claude' ? m.supportedEffortLevels : engine === 'codex' ? (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map((e: any) => e?.reasoningEffort) : null) : null;
    return [{ id, name: String(m.displayName ?? m.name ?? id).slice(0, 200), isDefault: m.isDefault === true || id === defaultId || (engine === 'claude' && id === 'default'), efforts: Array.isArray(effort) ? effort.filter((e: unknown): e is string => typeof e === 'string').slice(0, 10) : null }];
  }).slice(0, 200);
}
const EFFORT_VALUES = new Set<string>(EFFORT_LEVELS);
/** The effort levels in one ACP `configOptions` list: [] when it has no `thought_level` (the model takes none). */
function acpEfforts(options: unknown): string[] | null {
  if (!Array.isArray(options)) return null;
  const level = options.find((o: Obj) => o?.id === 'thought_level' || o?.id === 'thinking_level');
  if (!level) return [];
  if (!Array.isArray(level.options)) return null;
  return level.options.map((o: Obj) => o?.value).filter((v: unknown): v is string => typeof v === 'string' && EFFORT_VALUES.has(v)).slice(0, 10);
}
/**
 * ACP 1.5 lists `thought_level` only for the session's current model, and Orchestrator models have none (so an
 * effort sent to them is skipped). In this disposable session, select each model of the `model` option and keep the
 * levels its reply lists; an advertised id belongs to the longest option it starts with ("gemini-4-neon-high" →
 * "gemini-4-neon"). A refused or missing reply ends the probe and leaves the rest unknown (null); so does a reply that
 * does not confirm the model it was asked for, and so does `deadline`, kept inside discovery's own time limit so a slow
 * runtime costs the levels, never the model list.
 */
async function agyModelEfforts(rpc: JsonRpcPeer, sessionId: unknown, configOptions: unknown, models: DiscoveredModel[], deadline: number): Promise<DiscoveredModel[]> {
  const choices = Array.isArray(configOptions) ? configOptions.find((o: Obj) => o?.id === 'model')?.options : null;
  if (typeof sessionId !== 'string' || !Array.isArray(choices)) return models;
  const bases = choices.map((o: Obj) => o?.value).filter(validId).slice(0, 50);
  const levels = new Map<string, string[]>();
  for (const base of bases) {
    const left = Math.min(5_000, deadline - Date.now());
    if (left <= 0) break;
    try {
      const reply = await rpc.request<Obj | undefined>('session/set_config_option', { sessionId, configId: 'model', value: base }, { timeoutMs: left });
      const options = reply?.configOptions;
      if (!Array.isArray(options) || options.find((o: Obj) => o?.id === 'model')?.currentValue !== base) break;
      const efforts = acpEfforts(options);
      if (efforts) levels.set(base, efforts);
    } catch { break; }
  }
  const baseOf = (id: string) => bases.filter(base => id === base || id.startsWith(`${base}-`)).sort((a, b) => b.length - a.length)[0];
  return models.map(model => {
    const base = baseOf(model.id);
    return base !== undefined && levels.has(base) ? { ...model, efforts: levels.get(base)! } : model;
  });
}
export interface DiscoveryCommand { file: string; prefixArgs?: string[]; env?: Record<string, string | undefined>; cwd?: string }
/** No user/turn/prompt/authenticate requests. Close the process tree even on timeout or malformed output. */
export async function discoverModels(engine: ModelEngine, command: DiscoveryCommand, timeoutMs = 20_000): Promise<ModelDiscovery> {
  const scratch = mkdtempSync(join(tmpdir(), 'botling-models-'));
  try {
    const env = childEnvironment(command.env);
    if (engine === 'claude') {
      const signedOut = await new Promise<boolean>(resolve => {
        execFile(resolveExecutable(command.file, env), [...(command.prefixArgs ?? []), 'auth', 'status', '--json'],
          { env, cwd: command.cwd ?? scratch, timeout: Math.min(timeoutMs, 5_000), maxBuffer: 64 * 1024 }, (_error, stdout) => {
            try { resolve(JSON.parse(stdout).loggedIn === false); } catch { resolve(false); }
          });
      });
      if (signedOut) return discoveryFailure(engine, 'signed-out', 'Claude requires sign-in. Sign in through Claude, then retry.');
    }
    let args: string[];
    if (engine === 'claude') args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--settings', '{"disableAllHooks":true}'];
    else if (engine === 'codex') args = ['app-server'];
    else {
      // A disposable profile: never alter a bot conversation or global hooks/trust settings.
      const home = join(scratch, 'profile');
      const is15 = isAgy15Command(command.file);
      args = is15 ? agySpawnArgs(command.file, home) : [];
      mkdirSync(join(home, 'antigravity-acp'), { recursive: true, mode: 0o700 });
      mkdirSync(join(home, 'config'), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, 'antigravity-acp/settings.json'), '{"auth":{"type":"oauth-personal"}}', { mode: 0o600 });
      writeFileSync(join(home, 'config/hooks.json'), '{}');
      writeFileSync(join(home, 'config/mcp_config.json'), '{}');
      // Match ACP's existing runtime auth environment. Never send an authenticate request.
      for (const key of Object.keys(env)) if (!['HOME','USER','PATH','TMPDIR','LANG'].includes(key)) delete env[key];
      env.GEMINI_HOME = home;
      if (is15) env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
    }
    const proc = processTreeAdapter().spawn(resolveExecutable(command.file, env), [...(command.prefixArgs ?? []), ...args], { env, cwd: engine === 'agy' ? scratch : command.cwd ?? scratch });
    const child = proc.child;
    try {
      return await new Promise<ModelDiscovery>((resolve) => {
        let done = false;
        const finish = (result: ModelDiscovery) => { if (!done) { done = true; clearTimeout(timer); peer?.close('finished'); resolve(result); } };
        const fail = (status: ModelDiscovery['status'], message: string) => finish(discoveryFailure(engine, status, message));
        const timer = setTimeout(() => fail('error', 'Model discovery timed out. Retry when the engine is available.'), timeoutMs);
        // The ACP effort probe stops this long before the time limit, so the list it has is still returned.
        const probeDeadline = Date.now() + timeoutMs - Math.min(2_000, timeoutMs / 4);
        const ready = (values: DiscoveredModel[]) => finish({ status: 'ready', models: values, source: MODEL_SOURCES[engine], message: engine === 'agy' ? 'Models advertised by ACP. Access is checked when a task runs.' : 'Runtime catalog; account access is not guaranteed. No generation was requested.' });
        const oversize = () => fail('error', 'Model discovery response exceeded its limit.');
        const rejected = (code: unknown) => fail(code === -32000 && engine === 'agy' ? 'signed-out' : code === -32601 ? 'unsupported' : 'error', code === -32000 && engine === 'agy' ? 'ACP requires sign-in. Sign in through the engine, then retry.' : 'The engine rejected model discovery. Check sign-in and runtime support, then retry.');
        const transport = stdioTransport(child);
        let peer: JsonRpcPeer | undefined;
        child.stdin.on('error', () => {});
        child.stderr.resume(); // Provider diagnostics may contain auth URLs or secrets.
        child.once('error', (error: NodeJS.ErrnoException) => fail(error.code === 'ENOENT' ? 'unavailable' : 'error', 'Cannot start the configured engine. Check its installation and retry.'));
        child.once('close', () => fail('error', 'The engine closed before returning models. Check sign-in and retry.'));
        if (engine === 'claude') {
          // Claude's stream-json control protocol is not JSON-RPC: only the line splitter is shared.
          const lines = ndjsonLines({ maxLineBytes: MAX_LINE_BYTES, onOversize: oversize, onLine: line => {
            let m: Obj; try { m = JSON.parse(line); } catch { return; }
            if (!m || typeof m !== 'object' || m.type !== 'control_response' || m.response?.request_id !== 'models') return;
            const r = m.response;
            if (r.subtype !== 'success') fail('unsupported', 'This Claude runtime did not provide a model catalog. Keep the default or saved choice.');
            else if (!Array.isArray(r.response?.models)) fail('unsupported', 'This Claude runtime does not report supported models.');
            else ready(normalizeModels(engine, r.response.models));
          } });
          transport.onData(chunk => { if (!done) lines.push(chunk); });
          transport.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }));
          return;
        }
        const rpc = peer = new JsonRpcPeer(transport, {
          maxLineBytes: MAX_LINE_BYTES,
          onOversize: oversize,
          // An error line with no pending request still ends discovery, as before.
          onUnmatched: m => { if (m.error) rejected((m.error as { code?: unknown }).code); },
          onRequest: () => { throw new JsonRpcError(-32601, 'Discovery client has no action capabilities.'); },
        });
        const models: DiscoveredModel[] = [];
        const cursors = new Set<string>();
        let acp15 = false;
        const run = async () => {
          const init = await rpc.request<Obj | undefined>('initialize', engine === 'codex' ? { clientInfo: { name: 'botling_models', version: '2' } } : { protocolVersion: 1, clientInfo: { name: 'Botling', version: '2' }, clientCapabilities: {} });
          let page = 0;
          let params: Obj;
          let method: string;
          if (engine === 'codex') {
            rpc.notify('initialized');
            const account = await rpc.request<Obj | undefined>('account/read', { refreshToken: false });
            if (!account?.account && account?.requiresOpenaiAuth === true) return fail('signed-out', 'Codex requires sign-in. Sign in through Codex, then retry.');
            method = 'model/list'; params = { limit: 100, includeHidden: false };
          } else {
            const version = init?.protocolVersion === 1 ? isSupportedAcpServer(init?.agentInfo) : null;
            if (version === null) return fail('unsupported', 'The ACP runtime did not confirm its supported version.');
            acp15 = version === '1.5';
            method = 'session/new'; params = { cwd: scratch, mcpServers: [], _meta: { disableBuiltInTools: true, antigravity: { enabledTools: [] } } };
          }
          for (;;) {
            const result = await rpc.request<Obj | undefined>(method, params);
            const values = engine === 'codex' ? result?.data : result?.models?.availableModels;
            if (!Array.isArray(values)) return fail('unsupported', 'This runtime does not expose a model list. Keep the default or saved choice.');
            const listed = normalizeModels(engine, values, result?.models?.currentModelId);
            models.push(...(acp15 ? await agyModelEfforts(rpc, result?.sessionId, result?.configOptions, listed, probeDeadline) : listed));
            const cursor = engine === 'codex' ? result?.nextCursor : null;
            if (!cursor) return ready([...new Map(models.map(m => [m.id, m])).values()].slice(0, 200));
            if (typeof cursor !== 'string' || cursors.has(cursor) || ++page > 10) return fail('error', 'The model catalog returned invalid pagination.');
            cursors.add(cursor); params = { limit: 100, includeHidden: false, cursor };
          }
        };
        run().catch(error => {
          if (error instanceof JsonRpcError) rejected(error.code);
          else fail('error', 'The engine closed before returning models. Check sign-in and retry.');
        });
      });
    } finally { await proc.terminate({ graceMs: 200 }); }
  } catch { return discoveryFailure(engine, 'unavailable', 'The configured engine could not be queried. Check the runtime and retry.'); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
/** Only in-flight requests are shared. Refresh always queries the runtime again. */
export function modelDiscoveryService(query: (engine: ModelEngine, botId: string) => Promise<ModelDiscovery>) {
  const pending = new Map<string, Promise<ModelDiscovery>>();
  return (engine: ModelEngine, botId: string) => {
    const key = `${engine}:${botId}`;
    let result = pending.get(key);
    if (!result) { result = query(engine, botId).finally(() => pending.delete(key)); pending.set(key, result); }
    return result;
  };
}
