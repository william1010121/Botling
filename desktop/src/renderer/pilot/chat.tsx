import { useLayoutEffect, useRef, type ReactNode } from "react";
import MarkdownIt from "markdown-it/index.mjs";
import type { PilotMessage } from "../../contract/pilot";

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true });
markdown.renderer.rules.link_open = () => "<span>";
markdown.renderer.rules.link_close = () => "</span>";
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);

export function MessageText({ row }: { row: PilotMessage }) {
  return row.role === "user" ? row.text : <div className="markdown"
    dangerouslySetInnerHTML={{ __html: markdown.render(row.text) }} />;
}

export function History({ projectId, children, focusMessage }: {
  projectId: string; children: ReactNode; focusMessage?: string;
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
  return <section ref={list} onScroll={remember} className="messages" aria-label="訊息記錄">{children}</section>;
}
