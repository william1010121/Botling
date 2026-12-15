// The defaults every offline HTML card starts from: the theme variables (`--fg`, `--bg`, `--c1`…, light and dark) and the
// base type the chat's html_render cards get (core/app-tools/html-render.ts), and research-ticket report cards too
// (builtin-plugins/botling.tickets/src/report-md-frame.ts). Plain text, no imports: the plugin web bundle takes it as is.
export const HTML_RENDER_BASE_STYLE = `
/* Defaults for offline HTML attachments. */
:root{
  color-scheme:light dark;
  --bg:#FFFFFF;--fg:#1C1C1F;--fg-2:#5F5F68;--fg-3:#7A7A83;
  --grid:#E3E3E8;--axis:#CFCFD6;--surface:#F5F5F7;--border:#DADADF;--popover:#FFFFFF;
  --c1:#2F6FE0;--c2:#D9730D;--c3:#1E8A55;--c4:#7A4FD6;
  --c5:#D6336C;--c6:#0F8B8D;--c7:#B8860B;--c8:#6B7280;
  --accent:var(--c1);--pos:var(--c3);--neg:#D0342C;--warn:#B26A00;
  --r-sm:6px;--r:10px;--r-lg:12px;--gap:12px;--gutter:4px;
  --font:-apple-system,"PingFang TC","Noto Sans TC","Helvetica Neue",system-ui,sans-serif;
  --mono:ui-monospace,"SF Mono",Menlo,monospace;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#1B1B1F;--fg:#EDEDF0;--fg-2:#A0A0A8;--fg-3:#8E8E96;
    --grid:#2E2E35;--axis:#3A3A42;--surface:#232328;--border:#303037;--popover:#2C2C33;
    --c1:#4C8DFF;--c2:#F2A64A;--c3:#4CC38A;--c4:#B18CFF;
    --c5:#FF7AA2;--c6:#3CC4C6;--c7:#E3C34A;--c8:#9CA3AF;
    --neg:#FF8A80;--warn:var(--c2);
  }
}
html{scrollbar-width:none;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;text-size-adjust:100%}
html::-webkit-scrollbar{display:none}
body{margin:0;display:flow-root;font:14.5px var(--font);color:var(--fg)}
/* The chat frame is as wide as the reply's text column: no browser inset beside the chart (a figure's 40px). */
figure{margin-inline:0}
svg,img,canvas{max-width:100%}
svg text{font-variant-numeric:tabular-nums}
/* TeX is typeset to native MathML (html-math.ts), a little larger like the chat's formulas. */
math{font-size:1.08em}
pre,code,kbd,samp{font-family:var(--mono)}
:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.bt-title{margin:0;font-size:16px;font-weight:650;line-height:1.35}
.bt-sub{margin:3px 0 0;font-size:13px;line-height:1.4;color:var(--fg-2)}
`;
