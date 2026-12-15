// Settings → Engine setup → Gemini app: the switch for the loopback MCP connection (core/outside-mcp), the command to
// paste into the Gemini Mac app's Local MCP "Command" field (copy icon), and the two folders it uses. Off by default.
// Everything shown comes from the core's settings answer (`SettingsView.htmlMcp`); a refused folder stays in its field
// with the reason under it (CS-14). The look is the Satellites page's command line and icon buttons.
import React, { useEffect, useState } from "react";
import type { SettingsChange, SettingsView } from "../contract";
import { Icon } from "./icons";
import { Group, Row, Toggle } from "./settings-controls";

type Lang = SettingsView["effectiveLanguage"];
const t = (lang: Lang, en: string, zh: string) => (lang === "zh-Hant" ? zh : en);

function FolderField({ label, value, placeholder, lang, onSave }: { label: string; value: string | null; placeholder: string; lang: Lang; onSave: (value: string | null) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value ?? "");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDraft(value ?? ""); }, [value]);
  const dirty = draft.trim() !== (value ?? "");
  const save = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    try { await onSave(draft.trim() || null); } finally { setBusy(false); }
  };
  return (
    <span className="html-mcp-field">
      <input type="text" className="satellite-folder-path" aria-label={label} value={draft} placeholder={placeholder} disabled={busy}
        onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void save(); }} />
      <button type="button" className="satellite-icon-button" title={t(lang, "Save", "儲存")} aria-label={`${t(lang, "Save", "儲存")}: ${label}`}
        disabled={busy || !dirty} onClick={() => void save()}><Icon name="check" size={13} /></button>
    </span>
  );
}

/** The page's words (English, 繁體中文). */
const WORDS = {
  title: ["Gemini app", "Gemini App"],
  noteOn: ["In the Gemini Mac app: Connectors → + Custom → Local MCP. Name it Botling HTML and paste the command. "
    + "“Allow full file access” is not needed. Botling must be open. Gemini then has html_preview (PNG) and html_render (saves .html and .png).",
  "在 Gemini Mac App：Connectors → + Custom → Local MCP。名稱填 Botling HTML，貼上指令，不需要勾「Allow full file access」。"
    + "Botling 要開著。之後 Gemini 就能用 html_preview（回傳 PNG）和 html_render（存成 .html 和 .png）。"],
  noteOff: ["Off: nothing listens. When on, Botling listens on 127.0.0.1 only, with a new secret key each time.",
    "關閉時不會開任何連接埠。開啟後只聽 127.0.0.1，每次都換一把新的金鑰。"],
  toggle: ["Gemini app connection (Local MCP)", "Gemini App 連線（Local MCP）"],
  toggleHint: ["Lets the Gemini Mac app render HTML through Botling.", "讓 Gemini Mac App 透過 Botling 把 HTML 轉成圖片和檔案。"],
  ready: ["Ready. Only programs on this Mac that hold Botling's key can connect.", "已就緒。只有這台 Mac 上持有 Botling 金鑰的程式能連線。"],
  starting: ["Starting…", "啟動中…"],
  command: ["Command", "指令"],
  copy: ["Copy the command", "複製指令"],
  copied: ["Copied", "已複製"],
  output: ["Output folder", "輸出資料夾"],
  outputHint: ["html_render saves here. The default is inside ~/.local, which Gemini can read without full file access.",
    "html_render 存到這裡。預設在 ~/.local 裡，Gemini 不用完整檔案權限就讀得到。"],
  read: ["Readable folder", "可讀資料夾"],
  readHint: ["The only folder a file argument may come from (links and hidden folders are refused).", "file 參數只能讀這個資料夾裡的檔案（連結和隱藏資料夾一律拒絕）。"],
  readSame: ["Same as the output folder", "和輸出資料夾相同"],
  notSaved: ["That folder was not saved. Use an existing folder (an absolute path).", "這個資料夾沒有存下來。請用已存在的資料夾（絕對路徑）。"],
} as const;

export function GeminiConnection({ settings, change }: { settings: SettingsView; change: (next: SettingsChange) => Promise<boolean> }) {
  const lang = settings.effectiveLanguage;
  const w = (key: keyof typeof WORDS) => t(lang, WORDS[key][0], WORDS[key][1]);
  const mcp = settings.htmlMcp;
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!mcp) return null;
  const status = !mcp.enabled || mcp.problem ? null : mcp.listening ? w("ready") : w("starting");
  const saveFolder = (key: "htmlMcpOutputDir" | "htmlMcpReadRoot") => async (value: string | null) => {
    setProblem(null);
    const ok = await change({ key, value } as SettingsChange);
    if (!ok) setProblem(w("notSaved"));
    return ok;
  };
  const copy = () => {
    void navigator.clipboard?.writeText(mcp.command).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1_500); }, () => undefined);
  };
  return (
    <Group title={w("title")} note={mcp.enabled ? w("noteOn") : w("noteOff")}>
      <Toggle label={w("toggle")} checked={mcp.enabled} hint={w("toggleHint")}
        onChange={(value) => { setProblem(null); void change({ key: "htmlMcp", value }); }} />
      {mcp.enabled && <Row label={w("command")} hint={<>
        {status && <span role="status">{status}</span>}
        {mcp.problem && <span className="satellite-line tone-error" role="alert">{mcp.problem}</span>}
        <span className="satellite-command"><code>{mcp.command}</code>
          <button type="button" className="satellite-icon-button" title={copied ? w("copied") : w("copy")} aria-label={w("copy")} onClick={copy}>
            <Icon name={copied ? "check" : "doc"} size={12} /></button></span>
      </>} />}
      <Row label={w("output")} hint={w("outputHint")}>
        <FolderField label={w("output")} value={mcp.savedOutputDir} placeholder={mcp.outputDir} lang={lang} onSave={saveFolder("htmlMcpOutputDir")} />
      </Row>
      <Row label={w("read")} hint={w("readHint")}>
        <FolderField label={w("read")} value={mcp.savedReadRoot} placeholder={w("readSame")} lang={lang} onSave={saveFolder("htmlMcpReadRoot")} />
      </Row>
      {problem && <p className="settings-problem" role="alert">{problem}</p>}
    </Group>
  );
}
