// Remote v1 page (docs/remote-v1.md): copying a message or a code block, and quoting a reply into the composer. A quote is
// what the computer's chat writes there (`ccb.composer.insertQuote`, Web/src/composer.ts `quoteAppend`): each line after
// "> ", as a paragraph of its own.
import { selectionText } from "./math";
import { h, svg } from "./dom";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
export const ACTION_WORDS = zh
  ? { copy: "複製訊息", code: "複製程式碼", quote: "引用回覆", selection: "引用選取的文字" }
  : { copy: "Copy the message", code: "Copy the code", quote: "Quote the reply", selection: "Quote the selection" };

export const COPY = "M9 9h9a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18 20h-7.5A1.5 1.5 0 0 1 9 18.5zM15 9V5.5A1.5 1.5 0 0 0 13.500 4H6a1.500 1.500 0 0 0-1.500 1.500v8A1.500 1.500 0 0 0 6 15h3";
export const QUOTE = "M9.500 7H5.500v6h4v-2.500M9.500 10.500c0 3-1.500 5-4 6M18.500 7h-4v6h4v-2.500M18.500 10.500c0 3-1.500 5-4 6";
const DONE = "m5 12.500 4.500 4.500L19 7.500";

/** The most of a long reply that goes into the composer (the whole message may then still be sent, to any host). */
const QUOTED = 2_000;

export function quoteOf(text: string): string {
  const body = text.replace(/^\n+|\s+$/g, "");
  const cut = body.length > QUOTED ? `${body.slice(0, QUOTED).replace(/[\ud800-\udbff]$/, "")}…` : body;
  return cut.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
}

export function quoteAppend(draft: string, quote: string): string {
  const before = !draft ? "" : draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return `${draft}${before}${quote}\n\n`;
}

/** A reply's words without its charts' marker lines. */
export const spoken = (text: string): string => text.replace(/^<render[ \t]+id[^\n]*\/>[ \t]*(\n|$)/gm, "").trim();

export function actionButton(act: "copy" | "quote" | "code", icon: string): HTMLButtonElement {
  return h("button", { class: "act", "data-act": act, title: ACTION_WORDS[act], "aria-label": ACTION_WORDS[act] }, svg(icon, ACTION_WORDS[act]));
}

/** A copy button over each code block (outside its own sideways scroll). Pressed by the page's one listener. */
export function decorateCode(nodes: HTMLElement[]): void {
  for (const pre of nodes.flatMap((node) => [...node.querySelectorAll("pre")])) {
    const wrap = h("div", { class: "code-wrap" });
    pre.replaceWith(wrap);
    wrap.append(pre, actionButton("code", COPY));
  }
}

/** Writes `text` to the clipboard (also where the page is not a secure one); the button shows a tick for a moment. */
export async function copy(text: string, button: Element): Promise<void> {
  let done = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); done = true; }
  } catch { /* the older way below */ }
  if (!done) {
    const field = h("textarea", { class: "sr", readonly: true });
    field.value = text;
    button.ownerDocument.body.append(field);
    field.select();
    try { done = button.ownerDocument.execCommand("copy"); } catch { done = false; }
    field.remove();
  }
  const path = button.querySelector("path");
  if (!done || !path) return;
  const was = button.getAttribute("data-icon") ?? path.getAttribute("d")!;
  button.setAttribute("data-icon", was);
  path.setAttribute("d", DONE);
  button.classList.add("done");
  setTimeout(() => { path.setAttribute("d", was); button.classList.remove("done"); }, 1_200);
}

/** The words selected inside one reply of `lines` ("" when there are none, or they run over more than one). */
export function selectedReply(lines: HTMLElement): string {
  const selection = lines.ownerDocument.getSelection?.();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return "";
  const line = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest(".line.role-bot .bubble") ?? null;
  const from = line(selection.anchorNode);
  if (!from || from !== line(selection.focusNode) || !lines.contains(from)) return "";
  return (selectionText(selection) ?? selection.toString()).trim();
}
