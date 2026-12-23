// A bot's "Always allow" entries, in its settings panel: a row with how many there are, opening the list; each entry in
// words with what it lets through, and a button that takes it back. An entry leaves the list only when the core answers
// that it is gone.
import React, { useEffect, useRef, useState } from "react";
import type { Client } from "./client";
import { Icon } from "./icons";
import { Group, Row, why } from "./settings-controls";
import { tIn } from "../../../Web/src/i18n";

/** An entry (core/permission-rules.ts) as words and the thing it lets through; `every`: a whole tool, not one call. */
export function alwaysEntry(entry: string, lang: string | null | undefined): { what: string; value: string; every: boolean } {
  const open = entry.indexOf("(");
  if (open > 0 && entry.endsWith(")")) {
    const tool = entry.slice(0, open);
    const body = entry.slice(open + 1, -1);
    // Claude's rule paths: `//x` is the absolute /x, `/x` is x inside the bot's folder.
    const path = body.startsWith("//") ? body.slice(1) : body.startsWith("/") ? `.${body}` : body;
    if (tool === "Bash") return { what: tIn(lang, "shell.alwaysAllowed.command"), value: body, every: false };
    if (tool === "Edit") return { what: tIn(lang, "shell.alwaysAllowed.edit"), value: path, every: false };
    if (tool === "Read") return { what: tIn(lang, "shell.alwaysAllowed.read"), value: path, every: false };
    if (tool === "WebFetch" && body.startsWith("domain:")) return { what: tIn(lang, "shell.alwaysAllowed.site"), value: body.slice("domain:".length), every: false };
    return { what: tool, value: body, every: false };
  }
  return { what: tIn(lang, "shell.alwaysAllowed.every"), value: entry, every: true };
}

export function AlwaysAllowed({ client, botId, phase, lang }: { client: Client; botId: string; phase: string; lang: string | null }) {
  const [entries, setEntries] = useState<string[] | null>(null);
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [removing, setRemoving] = useState<readonly string[]>([]);
  // Which answer is the newest: a read that was asked before a removal was answered must not put the entry back.
  const latest = useRef(0);
  const read = () => {
    const ask = ++latest.current;
    void client.request({ type: "bot.alwaysAllowed", botId }).then(
      (answer) => { if (ask === latest.current && Array.isArray(answer?.entries)) { setEntries(answer.entries); setUnread(null); } },
      (failure) => { if (ask === latest.current) setUnread(why(failure)); });
  };
  // Again when the list is opened and when the bot's state moves (a card answered "Always allow" adds one).
  useEffect(read, [client, botId, open, phase]);
  const remove = (entry: string) => {
    setFailed(null);
    setRemoving((now) => [...now, entry]);
    void client.request({ type: "bot.alwaysAllowed.remove", botId, entry }).then(
      (answer) => {
        if (!Array.isArray(answer?.entries)) { setFailed(""); read(); return; }
        latest.current += 1;
        setEntries(answer.entries);
      },
      (failure) => { setFailed(why(failure)); read(); },
    ).finally(() => setRemoving((now) => now.filter((one) => one !== entry)));
  };
  const title = tIn(lang, "shell.alwaysAllowed.title");
  const label = tIn(lang, "shell.alwaysAllowed.label");
  return (
    <Group title={title} className="always-allowed">
      <Row label={label}>
        <button type="button" className="always-allowed-open" aria-expanded={open} aria-label={`${label}: ${entries?.length ?? "…"}`} disabled={!entries} onClick={() => setOpen(!open)}>
          {entries?.length ?? "…"} <span className="always-allowed-arrow" aria-hidden="true">▾</span>
        </button>
      </Row>
      {unread !== null && <p className="always-allowed-problem" role="alert">{tIn(lang, "shell.alwaysAllowed.unread", { error: unread })}</p>}
      {failed !== null && <p className="always-allowed-problem" role="alert">{tIn(lang, "shell.alwaysAllowed.failed", { error: failed })}</p>}
      {open && entries && (entries.length === 0
        ? <p className="always-allowed-empty">{tIn(lang, "shell.alwaysAllowed.empty")}</p>
        : <ul className="always-allowed-list">
          {entries.map((entry) => {
            const shown = alwaysEntry(entry, lang);
            const name = `${tIn(lang, "shell.alwaysAllowed.remove")}: ${shown.what} ${shown.value}`;
            return (
              <li key={entry}>
                <div className="always-allowed-entry">
                  <span className="settings-hint">{shown.what}</span>
                  <code>{shown.value}</code>
                </div>
                <button type="button" className="satellite-icon-button" title={tIn(lang, "shell.alwaysAllowed.remove")} aria-label={name}
                  disabled={removing.includes(entry)} onClick={() => remove(entry)}><Icon name="trash" /></button>
              </li>
            );
          })}
        </ul>)}
    </Group>
  );
}
