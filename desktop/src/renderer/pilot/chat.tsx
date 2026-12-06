import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import MarkdownIt from "markdown-it/index.mjs";
import type { PilotMessage } from "../../contract/pilot";
import { parsePilotLink } from "../../contract/pilot-wire";

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
markdown.validateLink = (href) => !!parsePilotLink(href);
markdown.renderer.rules.link_open = (tokens, index) => {
  const href = markdown.utils.escapeHtml(tokens[index].attrGet("href") ?? "");
  return `<a role="link" tabindex="0" data-href="${href}" title="${href}">`;
};
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);

const fence = markdown.renderer.rules.fence!;
markdown.renderer.rules.fence = (tokens, index, options, env, self) => {
  const language = markdown.utils.escapeHtml(tokens[index].info.trim().split(/\s+/, 1)[0]);
  const copy = '<path d="M6 6h7v7H6zM10 3H3v7" data-copy-icon />';
  const check = '<path d="M3.5 8l3 3 6-6" data-copied-icon />';
  const icon = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">${copy}${check}</svg>`;
  return `<div class="code-block"><div class="code-head"><span>${language}</span>
    <button type="button" class="code-copy" title="複製程式碼" aria-label="複製程式碼">${icon}</button></div>
    ${fence(tokens, index, options, env, self)}</div>\n`;
};

async function copyCode(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // The shell can deny clipboard permission; copy through the current selection instead.
    return copyWithSelection(text);
  }
  return copyWithSelection(text);
}

function copyWithSelection(text: string) {
  const previous = document.activeElement;
  const area = document.createElement("textarea");
  area.className = "copy-buffer";
  area.value = text;
  area.readOnly = true;
  document.body.append(area);
  try {
    area.select();
    return document.execCommand?.("copy") ?? false;
  } catch {
    return false;
  } finally {
    area.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

export function MessageText({ row }: { row: PilotMessage }) {
  const html = useMemo(() => row.role === "user" ? undefined : markdown.render(row.text), [row.role, row.text]);
  const [status, setStatus] = useState("");
  const feedback = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copied = useRef<HTMLButtonElement | undefined>(undefined);
  const actions = useRef(0);
  useEffect(() => () => { actions.current++; clearTimeout(feedback.current); }, []);

  function showStatus(message: string, button?: HTMLButtonElement) {
    clearTimeout(feedback.current);
    copied.current?.removeAttribute("data-copied");
    copied.current = button;
    button?.setAttribute("data-copied", "");
    setStatus(message);
    feedback.current = setTimeout(() => {
      copied.current?.removeAttribute("data-copied");
      copied.current = undefined;
      setStatus("");
    }, 1600);
  }

  async function activate(event: MouseEvent<HTMLDivElement>) {
    if (!(event.target instanceof Element)) return;
    const href = event.target.closest<HTMLAnchorElement>("a[data-href]")?.dataset.href;
    if (href) {
      const action = ++actions.current;
      try {
        if (!window.pilot?.openExternal) throw new Error("Link action unavailable.");
        await window.pilot.openExternal(href);
      } catch {
        if (action === actions.current) showStatus("無法開啟連結");
      }
      return;
    }
    const button = event.target.closest<HTMLButtonElement>("button.code-copy");
    const code = button?.closest(".code-block")?.querySelector("pre > code");
    if (!code || !button) return;
    const action = ++actions.current;
    const ok = await copyCode(code.textContent ?? "");
    if (action === actions.current && button.isConnected) showStatus(ok ? "已複製" : "無法複製程式碼", ok ? button : undefined);
  }

  if (html === undefined) return row.text;
  return <>
    <div className="markdown" onClick={activate} onKeyDown={(event) => {
      if (event.key !== "Enter" || !(event.target instanceof HTMLAnchorElement) || !event.target.dataset.href) return;
      event.preventDefault();
      event.target.click();
    }} dangerouslySetInnerHTML={{ __html: html }} />
    <span aria-live="polite" className={status === "已複製" ? "copy-buffer" : "chat-action-status"}>{status}</span>
  </>;
}

/** Group contiguous bot notes on the board beneath each user message. */
export function ChatBoards({ rows, renderMessage, live }: {
  rows: PilotMessage[]; renderMessage(row: PilotMessage): ReactNode; live?: ReactNode;
}) {
  const turns: { prompt?: PilotMessage; replies: PilotMessage[] }[] = [{ replies: [] }];
  for (const row of rows) {
    if (row.role === "user") turns.push({ prompt: row, replies: [] });
    else turns.at(-1)!.replies.push(row);
  }
  return turns.map(({ prompt, replies }, index) => {
    const current = index === turns.length - 1 ? live : undefined;
    if (!prompt && !replies.length && !current) return null;
    return <div className="chat-turn" key={prompt?.id ?? "opening"}>
      {prompt && renderMessage(prompt)}
      {(replies.length > 0 || current) && <div className="chat-board">
        {replies.map(renderMessage)}
        {current}
      </div>}
    </div>;
  });
}

export function History({ projectId, children, focusMessage, board }: {
  projectId: string; children: ReactNode; focusMessage?: string; board?: boolean;
}) {
  const focused = useRef<string | undefined>(undefined);
  const list = useRef<HTMLElement>(null);
  const anchor = useRef<{ id?: string; top: number; bottom: boolean; projectId: string } | null>(null);
  function remember() {
    const node = list.current;
    if (!node) return;
    const visible = [...node.querySelectorAll<HTMLElement>("[data-message]")].find((row) =>
      row.offsetTop + row.offsetHeight > node.scrollTop);
    anchor.current = {
      id: visible?.dataset.message, top: (visible?.offsetTop ?? 0) - node.scrollTop,
      bottom: node.scrollHeight - node.clientHeight - node.scrollTop < 24, projectId,
    };
  }
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const focus = focusMessage && /^\d+$/.test(focusMessage) ? focusMessage : undefined;
    if (focus !== focused.current) {
      const row = focus && node.querySelector<HTMLElement>(`[data-message="${focus}"]`);
      if (row) {
        row.scrollIntoView({ block: "center" });
        focused.current = focus;
        remember();
        return;
      }
      if (!focus) focused.current = undefined;
    }
    const previous = anchor.current;
    if (!previous || previous.projectId !== projectId || previous.bottom) node.scrollTop = node.scrollHeight;
    else {
      const row = node.querySelector<HTMLElement>(`[data-message="${previous.id ?? ""}"]`);
      if (row) node.scrollTop = row.offsetTop - previous.top;
    }
    remember();
  });
  return <section ref={list} onScroll={remember} className={board ? "messages chat-boards" : "messages"} aria-label="訊息記錄">{children}</section>;
}
