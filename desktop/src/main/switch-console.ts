import { APP_ORIGIN } from "./commands/origin";

interface ConsoleFrame {
  url: string;
  parent: object | null;
}

const PREFIX = "Botling perf ";
const MARK = /^(switch\.(click|applied|railPaint)|chat\.(schedule|flush)|web\.(setState|firstPaint))$/;
type Detail = Record<string, string | number | boolean>;

/** Accept only the shell document, native editor, or a direct chat child of the shell. */
export function recordSwitchConsole(message: string, frame: ConsoleFrame | null, root: ConsoleFrame, shell: boolean, native: boolean,
  record: (mark: string, detail: Detail) => void, note: (reason: string) => void): void {
  if (!message.startsWith(PREFIX) || message.length > 512 || !frame) return;
  const url = frame.url.split("?")[0];
  const chat = url === "botling-chat://chat/chat.html";
  const shellPage = root.url.split("?")[0] === `${APP_ORIGIN}/index.html`;
  const trusted = frame === root ? (shell && shellPage) || (native && chat) : shell && shellPage && chat && frame.parent === root;
  if (!trusted) return;
  try {
    const { mark, ...detail } = JSON.parse(message.slice(PREFIX.length));
    if (typeof mark === "string" && MARK.test(mark) && Object.values(detail).every(value =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean")) record(mark, detail);
  } catch (error) {
    note(`switch telemetry: invalid console record (${error instanceof SyntaxError ? "invalid JSON" : "invalid detail"})`);
  }
}
