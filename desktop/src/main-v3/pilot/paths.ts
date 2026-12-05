import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export function privateDirectory(path: string, create = false): string {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Pilot requires a private directory owned by the current user.");
  }
  return realpathSync.native(path);
}

export function pilotDirs(root: string) {
  const home = privateDirectory(root, true);
  const profile = privateDirectory(join(home, "profile"), true);
  const state = privateDirectory(join(home, "state"), true);
  const workspace = privateDirectory(join(home, "workspace"), true);
  return { profile, state, workspace, runtime: home };
}

export function pilotSocket(state: string): string {
  if (!isAbsolute(state)) throw new Error("Pilot state directory must be absolute.");
  const path = `${privateDirectory(state)}/botling.sock`;
  if (Buffer.byteLength(path) >= 104) throw new Error("Pilot socket path must be shorter than 104 bytes.");
  return path;
}

export function claimPilotProfile(
  app: Pick<Electron.App, "setName" | "setPath" | "requestSingleInstanceLock">, profile: string,
): boolean {
  app.setName("Botling Core Pilot");
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  return app.requestSingleInstanceLock();
}
