// A `file:` URL never reaches a page: the renderer and Web sources mention `file:` only in the places below (a mapping to
// the chat origin, a link matcher, a policy), and the chat page's CSP allows no file: image, video or frame.
// Line-based: a line that mentions `file:` (not `file: File|string|RunFile`, not a comment line) must match the allowlist
// entry for its file. Keyed `<check>`; the allowlist lives here, so a new mention fails instead of entering a baseline.
import { lineOf, makeResult } from "../lib.mjs";

const ALLOWED = [
  ["desktop/src/renderer/payload.ts", /file\.url\.startsWith\("file:"\) \? attachmentURL\(/], // maps an attachment to the chat origin
  ["desktop/src/renderer/plugin-commands.ts", /return text\.startsWith\("file:"\) \? text : null/], // a link's file URL, for matching
  ["Web/src/link-menu.ts", /startsWith\("file:"\) \? text : null|\/\^\(https\?\|file\):\/i\.test\(text\)/], // link matching
  ["Web/src/lightbox.ts", /url\.startsWith\("file:"\) \|\||\/\^file:\\\/\\\/\/i\.test\(url\)\) return url/], // "show in Finder" / drag-out checks
  ["Web/src/component-frames.ts", /if \(\/\^file:\/i\.test\(value\)\)/], // a card's file URL to its path
  ["Web/src/source-snapshot.ts", /csp\.content = /], // the snapshot page's policy
  ["Web/src/chat.html", /Content-Security-Policy/], // the 1.x Swift app's page (desktop serves src/renderer/chat-frame/chat.html)
];
const SKIP_DIR = /\/(?:node_modules|vendor|locales)\//;

export default {
  id: "file-url",
  description: "file: URL literals in renderer/Web sources only where allowlisted; CHAT_CSP and chat.html allow no file:",
  granular: true,
  run(files, ctx) {
    const r = makeResult();
    const scanned = [...files, ...(ctx.assets ?? [])].filter((f) => /^(desktop\/src\/renderer|Web\/src)\//.test(f.path) && !SKIP_DIR.test(f.path) && !/\.test\.[cm]?[jt]sx?$/.test(f.path) && !/(^|\/)test\//.test(f.path) && /\.(?:[cm]?[jt]sx?|html)$/.test(f.path));
    for (const f of scanned) {
      // Not stripComments: a regex literal such as /^file:\/\//i would look like a comment start. Comment lines are skipped whole.
      const raw = f.text.split("\n");
      raw.forEach((text, i) => {
        const code = text.replace(/\bfile:\s*(File|string|RunFile)\b/g, "");
        if (!/(?<![A-Za-z0-9_$])file:/i.test(code) || /^\s*(\/\/|\*|\/\*)/.test(code)) return;
        const allowed = ALLOWED.some(([name, pattern]) => f.path === name && pattern.test(code));
        if (!allowed) r.add("file-mention", f.path, i + 1, `a \`file:\` URL in code: ${code.trim().slice(0, 100)} (the chat origin serves local files; allow a new mention in rules/file-url.mjs only with a reason)`);
      });
    }
    // The desktop chat page's own policy allows no file: picture, video or frame at all.
    const csp = files.find((f) => f.path.startsWith("desktop/src/main/") && /(?:const|let)\s+CHAT_CSP\s*=\s*\[/.test(f.text));
    if (!csp) {
      r.add("chat-csp", "desktop/src/main/", 1, "no `const CHAT_CSP = [` in desktop/src/main; update this rule to where the chat page's policy lives");
    } else {
      const m = /CHAT_CSP\s*=\s*\[([\s\S]*?)\]\.join/.exec(csp.text);
      const policy = m?.[1] ?? "";
      const line = lineOf(csp.text, m?.index ?? 0);
      if (!m) r.add("chat-csp", csp.path, line, "CHAT_CSP is no longer an array joined with .join; update this rule");
      if (!/img-src 'self'/.test(policy)) r.add("chat-csp", csp.path, line, "CHAT_CSP must have img-src 'self'");
      if (/file:/.test(policy)) r.add("chat-csp", csp.path, line, "CHAT_CSP must not allow file:");
    }
    const html = (ctx.assets ?? []).find((f) => f.path === "desktop/src/renderer/chat-frame/chat.html");
    if (!html) r.add("chat-csp", "desktop/src/renderer/chat-frame/chat.html", 1, "chat.html is gone (or the lint context has no assets); update this rule");
    else if (/file:/.test(html.text)) r.add("chat-csp", html.path, lineOf(html.text, html.text.indexOf("file:")), "chat.html must not mention file:");
    return r.done();
  },
};
