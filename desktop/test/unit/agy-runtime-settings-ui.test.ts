// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, beforeEach, afterEach } from 'vitest';
import { SettingsSheet } from '../../src/renderer/Settings';
import { settingsView } from '../../src/core/settings';
import type { Client } from '../../src/renderer/client';
import { loadSettingsShell, type SettingsShell } from "../settings-shell";
// Settings draws only from the settings plugin's slots (M7-02d): a test that renders it loads the plugin as the shell does.
let settingsShell: SettingsShell;
beforeEach(async () => { settingsShell = await loadSettingsShell(); });
afterEach(async () => { await settingsShell.stop(); });
it('makes official Antigravity runtime configuration discoverable in Engine setup', async () => {
 const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
 const client = { request: async (cmd: any) => cmd.type === 'doctor.run' ? { checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false } : ({ models: [] }), onEvent: () => () => {} } as unknown as Client;
 try {
  await act(async () => root.render(createElement(SettingsSheet, { client, settings: settingsView({}), bot: null, plugins: null, initialSection: 'setup', onClose() {} })));
  expect(host.querySelector('input[aria-label="Official ACP runtime path"]')).not.toBeNull();
  expect(host.textContent).toContain('Save and verify');
 } finally { await act(async () => root.unmount()); host.remove(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; }
});
it('keeps a rejected draft visible, saves a corrected path, and explains the environment override', async () => {
 const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
 const calls: any[] = [];
 let saved: string | null = null;
 const client = {request: async (cmd: any) => {
  calls.push(cmd);
  if (cmd.type === 'codex.models') return {models:[]};
  if (cmd.type === 'doctor.run') return {checks:[],isRunning:false,checkedAt:null,includedLatest:false,needsAttention:false};
  if (cmd.type === 'agy.runtime.check') return {saved,override:'/environment/runtime',effective:'/environment/runtime',valid:false,message:'Correct the environment override.'};
  if (cmd.type === 'settings.set') {
   if (cmd.change.value === 'bad') throw Error('Official runtime hash mismatch; choose ACP 1.4.3.');
   saved=cmd.change.value;return settingsView({agyAcpPath:saved});
  }
 }, onEvent: () => () => {}} as unknown as Client;
 const enter = async (value: string) => {
  await act(async () => {
   const input=host.querySelector<HTMLInputElement>('[aria-label="Official ACP runtime path"]')!;
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
   input.dispatchEvent(new Event('input',{bubbles:true}));
  });
 };
 const save = async () => {await act(async () => [...host.querySelectorAll('button')].find(b=>b.textContent==='Save and verify')!.click());};
 try {
  await act(async () => root.render(createElement(SettingsSheet,{client,settings:settingsView({}),bot:null,plugins:null,initialSection:'setup',onClose(){}})));
  expect(host.textContent).toContain('Environment override active: /environment/runtime');
  await enter('bad'); await save();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('hash mismatch');
  expect(host.querySelector<HTMLInputElement>('[aria-label="Official ACP runtime path"]')!.value).toBe('bad');
  expect(saved).toBeNull();
  await enter('/official/runtime'); await save();
  expect(saved).toBe('/official/runtime');
  expect(host.textContent).toContain('Environment override active: /environment/runtime');
  await enter(''); await save(); expect(saved).toBeNull();
  expect(calls.filter(c=>c.type==='settings.set')).toHaveLength(3);
 } finally {await act(async()=>root.unmount());host.remove();(globalThis as any).IS_REACT_ACT_ENVIRONMENT=false;}
});

it("describes ACP 1.5.x auto-detection and surfaces auto-upgrade from legacy managed 1.4.3", async () => {
 const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
 const legacy14 = "/Users/x/Library/Application Support/Botling/runtimes/antigravity/1.4.3/agy_acp_server.par";
 const agy15 = "/Users/x/.local/bin/agy";
 const client = {
  request: async (cmd: any) => {
   if (cmd.type === "codex.models") return { models: [] };
   if (cmd.type === "doctor.run") return { checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false };
   if (cmd.type === "agy.runtime.check") return { saved: legacy14, override: null, effective: agy15, valid: true, message: "Official ACP 1.5.x runtime and Botling helper verified." };
   return {};
  },
  onEvent: () => () => {},
 } as unknown as Client;
 try {
  await act(async () => root.render(createElement(SettingsSheet, { client, settings: settingsView({ agyAcpPath: legacy14 }), bot: null, plugins: null, initialSection: "setup", onClose() {} })));
  const input = host.querySelector<HTMLInputElement>("input[aria-label=\"Official ACP runtime path\"]")!;
  expect(input.placeholder).toContain("~/.local/bin/agy");
  expect(host.textContent).toContain("ACP 1.5.x");
  expect(host.textContent).toContain("~/.local/bin/agy");
  expect(host.textContent).toContain(`Active path: ${agy15}`);
  expect(host.textContent).toContain("Auto-upgraded from legacy managed ACP 1.4.3");
 } finally { await act(async () => root.unmount()); host.remove(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; }
});
