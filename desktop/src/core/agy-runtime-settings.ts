import { accessSync, constants, existsSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { verifyAcpRuntime } from './agent/agy-acp-verify';
import { verifyAgyFileHelper } from './agent/agy-mcp';
import { isAgy15Command, resolveAgyFileHelper } from './agent/agy-worker-policy';
import type { RawSettings } from './settings';

const location = 'Settings → Engines and subagents → Antigravity';
/** True when `saved` points to Botling's legacy managed ACP 1.4.3 runtime path under `home`. */
export function isLegacyManagedAgy14Path(saved: string, home: string): boolean {
  const normalized = normalize(saved);
  const appSupport = normalize(join(home, 'Library', 'Application Support'));
  if (!normalized.startsWith(appSupport + '/')) return false;
  return /^Botling(?: [^/]+)?\/runtimes\/antigravity\/1\.4\.3\/agy_acp_server\.par$/.test(normalized.slice(appSupport.length + 1));
}

export function agyRuntimeChoice(raw: RawSettings, env: NodeJS.ProcessEnv = process.env) {
  const saved = typeof raw.agyAcpPath === 'string' ? raw.agyAcpPath.trim() || null : null;
  // Preserve the explicit nonempty environment override, including invalid values: never silently fall back.
  const override = env.BOTLING_AGY_ACP_PATH || null;
  let detected: string | null = null;
  // Auto-detect Google's standalone ACP 1.5.x binary (~/.local/bin/agy) when env override is unset and saved is empty or legacy managed 1.4.3.
  if (
    !override &&
    env.BOTLING_AGY_ACP_PATH === undefined &&
    env.HOME &&
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    (!saved || isLegacyManagedAgy14Path(saved, env.HOME))
  ) {
    const candidate = join(env.HOME, '.local', 'bin', 'agy');
    if (existsSync(candidate)) detected = candidate;
  }
  return { saved, override, effective: override ?? detected ?? saved };
}

/** Only inspect pinned bytes/signatures/access. Never execute a runtime or perform OAuth. */
export function validateAgyRuntimePath(command: string, workspace: string) {
  try {
    verifyAcpRuntime(command);
    accessSync(command, constants.X_OK);
    if (!isAgy15Command(command)) accessSync(join(dirname(command), 'localharness_external'), constants.X_OK);
    const helper = resolveAgyFileHelper(command);
    verifyAgyFileHelper(helper, workspace);
    accessSync(helper, constants.X_OK);
  } catch (error) {
    throw new Error(`Antigravity runtime validation failed: ${(error as Error).message}. Open ${location} and select the official macOS arm64 agy binary (1.5 or a later 1.x) (or ACP 1.4.3 agy_acp_server.par with localharness_external) and the verified Botling file helper outside the project. Legacy CLI remains disabled.`);
  }
}

export function resolveAgyRuntime(raw: RawSettings, workspace: string, env: NodeJS.ProcessEnv = process.env) {
  const { effective, override } = agyRuntimeChoice(raw, env);
  if (!effective) throw new Error(`Antigravity runtime is not configured. Open Settings → Doctor to install locally, or ${location} to save the official ACP runtime path. Legacy CLI remains disabled.`);
  try { validateAgyRuntimePath(effective, workspace); }
  catch (error) { throw new Error(`${(error as Error).message}${override ? ' BOTLING_AGY_ACP_PATH overrides the saved setting; correct or remove that environment variable and restart the app.' : ''}`); }
  return effective;
}

export function agyRuntimeStatus(raw: RawSettings, workspace: string) {
  const choice = agyRuntimeChoice(raw);
  if (process.platform !== "darwin" || process.arch !== "arm64") return { ...choice, valid: false, message: "Antigravity ACP requires macOS arm64. Automatic local installation is unavailable on this host." };
  try {
    const effective = resolveAgyRuntime(raw, workspace);
    const label = isAgy15Command(effective) ? 'agy' : 'ACP 1.4.3';
    return { ...choice, valid: true, message: `Official ${label} runtime and Botling helper verified. Project location is checked again at launch; Google sign-in and connection have not been tested.` };
  } catch (error) { return { ...choice, valid: false, message: (error as Error).message }; }
}
