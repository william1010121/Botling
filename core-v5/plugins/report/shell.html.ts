// Botling Report shell, bundled as a snapshot module by the plugin loader.
export const shell = `<!doctype html>
<html lang="zh-Hant">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{TITLE}}</title>
<meta name="color-scheme" content="light dark">
<!--
  Botling free-form report shell. \`--build-report\` fills the title, KaTeX,
  body, and click-to-zoom lightbox slots below.
  Light and dark follow the system (prefers-color-scheme); <html data-theme="light|dark"> forces one.
-->
<style>
/* Botling tokens (Web/src/tokens.css): light = its [data-theme=light] set, dark = what the app draws. */
:root{color-scheme:light;
--ground:#F5F5F7;--side:#EDEDF0;--bubble:#FFFFFF;--selected:#E2E2E8;--hover:#EAEAEE;--line:#E3E3E8;--text:#1C1C1F;--muted:#5F5F68;--faint:#7A7A83;--chip:#EEEEF2;--blue:#2F6FE0;--green:#1E8A55;--orange:#B26A00;--orange-chart:#B26A00;--error:#D0342C;--border:#DADADF;--code:#F2F2F5;--unv:#8A8A93;--purple:#7A4FD6;--on-accent:#FFFFFF;
--sys:-apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC","Segoe UI",sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;
--ground:#0E0E10;--side:#141417;--bubble:#1B1B1F;--selected:#26262C;--hover:#1F1F24;--line:#232327;--text:#EDEDF0;--muted:#A0A0A8;--faint:#8E8E96;--chip:#2A2A31;--blue:#4C8DFF;--green:#4CC38A;--orange:#F2A64A;--orange-chart:#C97A1E;--error:#FF8A80;--border:#2E2E35;--code:#111114;--unv:#6C6C75;--purple:#B18CFF;--on-accent:#FFFFFF}}
:root[data-theme="dark"]{color-scheme:dark;
--ground:#0E0E10;--side:#141417;--bubble:#1B1B1F;--selected:#26262C;--hover:#1F1F24;--line:#232327;--text:#EDEDF0;--muted:#A0A0A8;--faint:#8E8E96;--chip:#2A2A31;--blue:#4C8DFF;--green:#4CC38A;--orange:#F2A64A;--orange-chart:#C97A1E;--error:#FF8A80;--border:#2E2E35;--code:#111114;--unv:#6C6C75;--purple:#B18CFF;--on-accent:#FFFFFF}
.c1{--c:var(--blue)}.c2{--c:var(--orange)}.c3{--c:var(--green)}.c4{--c:var(--purple)}.cm,.cb{--c:var(--unv)}.ca{--c:var(--blue)}
.t-good{--tone:var(--green)}.t-warn{--tone:var(--orange)}.t-bad{--tone:var(--error)}.t-info{--tone:var(--blue)}.t-neutral{--tone:var(--unv)}.t-none{--tone:var(--border)}
*{box-sizing:border-box}
html,body{margin:0;background:var(--ground);color:var(--text)}
body{font:16px/1.72 var(--sys);-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
.rpt{container:page/inline-size;background:var(--ground)}
.sr-only{position:absolute!important;left:0;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:normal;word-break:break-all;border:0}
:focus-visible{outline:2px solid var(--blue);outline-offset:3px}
code{font:.85em var(--mono);background:var(--chip);border-radius:6px;padding:.1em .4em}

/* Report layout and surfaces derived from the Botling palette. */
.rp{
  --pad:clamp(14px,2.2cqi,22px);
  --inset:color-mix(in srgb,var(--side) 62%,var(--bubble));
  --shadow:0 1px 2px rgb(0 0 0 / .06);
  max-width:920px;margin:0 auto;padding:clamp(28px,4.2cqi,56px) clamp(18px,3.8cqi,48px) 48px;
  display:flex;flex-direction:column;gap:18px;container:report/inline-size
}
.rp h1,.rp h2,.rp h3,.rp h4,.rp p{margin:0}
.rp a{color:color-mix(in srgb,var(--blue) 80%,var(--text))}
.rp-head{padding:0 0 14px}
.eyebrow,.kicker{font-size:12px;font-weight:650;color:var(--muted);letter-spacing:.05em}
.rp-head .eyebrow{color:color-mix(in srgb,var(--blue) 74%,var(--text))}
.rp h1{font-size:clamp(28px,4.7cqi,44px);font-weight:700;letter-spacing:-.027em;line-height:1.2;text-wrap:balance}
.rp-head .eyebrow + h1{margin-top:8px}
.rp-head .subtitle{color:var(--muted);margin-top:12px;text-wrap:pretty}
.rp > .lead{font-size:clamp(17px,2.2cqi,19px);line-height:1.72}
.rp-meta,.rp-jump{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.rp-meta{margin-top:14px}
.rp-tools{display:flex;align-items:center;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;margin-top:16px}
.rp-controls{display:flex;gap:6px;margin-inline-start:auto}
.rp-controls button,.rp-jump a{
  background:var(--bubble);border:1px solid var(--border);color:var(--text);border-radius:8px;
  min-height:32px;padding:4px 10px;font:600 12px/1.4 var(--sys);cursor:pointer;text-decoration:none
}
.rp-jump a{display:inline-flex;align-items:center;border-radius:100px}
.rp-controls button{display:grid;place-items:center;width:34px;padding:0}
.rp-controls svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.55;stroke-linecap:round;stroke-linejoin:round}
.rp-controls [hidden]{display:none}
.rp-controls [aria-pressed="true"]{background:var(--inset);color:color-mix(in srgb,var(--blue) 75%,var(--text))}
.rp-controls button:hover,.rp-jump a:hover{background:var(--hover)}
.rp [id]{scroll-margin-top:16px}

.pill,.badge{
  display:inline-flex;align-items:center;max-width:100%;border:1px solid color-mix(in srgb,var(--tone,var(--border)) 34%,var(--border));
  border-radius:100px;padding:2px 9px;font-size:12px;font-weight:650;line-height:1.4;
  color:color-mix(in srgb,var(--tone,var(--muted)) 72%,var(--text));
  background:color-mix(in srgb,var(--tone,var(--chip)) 10%,var(--bubble))
}
.pill.t-neutral{color:var(--muted)}
.ok{--tone:var(--green)}.warn{--tone:var(--orange)}.err{--tone:var(--error)}.info{--tone:var(--blue)}

.verdict{
  --verdict-accent:var(--tone,var(--blue));
  background:var(--bubble);
  border:1px solid var(--border);border-inline-start:4px solid var(--verdict-accent);
  border-radius:16px;padding:var(--pad);box-shadow:var(--shadow)
}
.vlabel{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;font-weight:700;color:color-mix(in srgb,var(--verdict-accent) 70%,var(--text));letter-spacing:.04em}
.vreason{font-weight:500;color:var(--muted);letter-spacing:0;font-size:13px}
.rp .vline{font-size:clamp(19px,2.5cqi,28px);font-weight:680;line-height:1.4;letter-spacing:-.014em;margin-top:8px;text-wrap:pretty}
.overview{background:var(--bubble);border:1px solid var(--border);border-left:4px solid var(--blue);border-radius:16px;padding:18px 24px 16px;margin-bottom:18px}
.overview h2{font-size:12.5px;font-weight:650;color:var(--blue);letter-spacing:.04em;margin-bottom:10px!important}
.overview dl{margin:0;display:flex;flex-direction:column;gap:10px}
.overview dl>div{display:grid;grid-template-columns:6.5em 1fr;gap:12px;align-items:baseline}
.overview dt{font-size:12.5px;font-weight:650;color:var(--faint)}
.overview dd{margin:0;font-size:15.5px;line-height:1.65;color:var(--text)}
.vmore{display:flex;flex-direction:column;gap:6px;margin:12px 0 0!important;padding-top:12px;border-top:1px solid var(--line)}
.vmore>div{display:flex;gap:10px;align-items:baseline}
.vmore dt{flex:none;min-width:4.5em;font-size:12px;font-weight:650;color:var(--faint);letter-spacing:.04em}
.vmore dd{margin:0;font-size:15px;line-height:1.55;color:var(--text)}
.vrisk dt{color:var(--orange)}
.vplan{display:block;font-size:13.5px;color:var(--muted)}
.plan{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:16px!important;padding-top:14px;border-top:1px solid var(--line)}
.plabel{font-size:12.5px;color:var(--faint);margin-right:4px}
.pstep-wrap{display:inline-flex;align-items:center;gap:8px}
.pstep{display:inline-flex;align-items:center;gap:8px;min-height:32px;padding:4px 12px 4px 6px;border-radius:10px;background:var(--chip);font-size:13.5px}
.pstep i,.asks ol i{font-style:normal;flex:none;width:20px;height:20px;border-radius:50%;background:var(--blue);color:var(--on-accent);font-size:11.5px;font-weight:650;display:inline-flex;align-items:center;justify-content:center}
.parr{color:var(--faint)}

/* Sections, disclosures and responsive comparisons. */
.sec{display:flex;flex-direction:column;gap:14px;min-width:0}
.rp > .sec{padding-top:clamp(16px,2.4cqi,24px);margin-top:8px;border-top:1px solid var(--border)}
.kicker{margin-bottom:4px}
.sec > h2,.sh h2{font-size:clamp(21px,3cqi,27px);font-weight:680;line-height:1.34;letter-spacing:-.02em;text-wrap:pretty}
.sec > h3{font-size:17px;line-height:1.4}
.sec > p,.blk-prose p{text-wrap:pretty}
.sec-index{
  display:inline-grid;place-items:center;min-width:2em;min-height:1.8em;margin-inline-end:6px;
  border-radius:6px;background:var(--inset,var(--chip));color:var(--text);font-variant-numeric:tabular-nums
}
.rp details{margin:0;background:var(--bubble);border:1px solid var(--border);border-radius:12px}
.rp details>summary{
  cursor:pointer;list-style:none;display:grid;grid-template-columns:.85em minmax(0,1fr);align-items:baseline;
  gap:0 8px;padding:12px var(--pad);border-radius:inherit
}
.rp details>summary::-webkit-details-marker{display:none}
.rp details>summary::before{content:"";border:solid var(--muted);border-width:0 1.5px 1.5px 0;width:6px;height:6px;rotate:-45deg;align-self:center}
.rp details[open]>summary::before{rotate:45deg}
.rp details[open]>summary{border-bottom:1px solid var(--line);border-end-start-radius:0;border-end-end-radius:0}
.rp details>summary:hover{background:var(--hover)}
.rp details>summary>*{grid-column:2}
.rp details>summary .kicker{margin:0;color:var(--muted)}
.rp details>summary h2{font-size:15px;font-weight:650;line-height:1.45}
.rp details[open]{padding-bottom:var(--pad)}
.rp details>summary~*{min-width:0;max-width:none;margin:14px var(--pad) 0}
.rp details>.overview{padding:0;background:none;border:0;border-radius:0}
.rp details>pre{overflow-x:auto;padding:12px;background:var(--inset);border-radius:8px}
.rp details>pre code{padding:0;background:none;font-size:13px}
.rp details>:is(ul,ol){padding-inline-start:1.5em}
.more-h{font-size:12.5px;font-weight:650;color:var(--muted);letter-spacing:.04em;margin:20px 0 0!important}

.row,.grid-2,.grid-3,.split-fig,.kpi-grid{display:grid;gap:12px;align-items:stretch;margin:0}
.row{grid-template-columns:repeat(12,minmax(0,1fr))}
.grid-2{grid-template-columns:repeat(2,minmax(0,1fr))}
.grid-3{grid-template-columns:repeat(3,minmax(0,1fr))}
.split-fig{grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);align-items:start}
.split-fig>*{min-width:0}
.split-fig>.sec{margin-top:0;gap:10px}
.cell{grid-column:span var(--span,12);min-width:0;display:flex;flex-direction:column}
.cell>.blk{flex:1}
.r-split .cell>.blk-prose,.r-split .cell>.blk-callout,.r-split .cell>.blk-quote{flex:0 1 auto;align-self:stretch}
.r-split{align-items:center}
.layout-card,.kpi-grid>.kpi{
  min-width:0;padding:var(--pad);background:var(--bubble);border:1px solid var(--border);
  border-radius:12px;box-shadow:var(--shadow)
}
.layout-card>.badge{margin-bottom:8px}
.layout-card h3{font-size:16px;line-height:1.4}
.layout-card :is(h3,p)+p{margin-top:7px;color:var(--muted)}
.layout-card :is(ul,ol){padding-inline-start:1.2em;margin:8px 0 0}
.layout-card li+li{margin-top:5px}
.kpi-grid{grid-template-columns:repeat(auto-fit,minmax(min(100%,12em),1fr))}
.kpi-grid>.kpi{padding:14px var(--pad);font-size:14px}
.kpi-grid .kv{flex-wrap:wrap}

.asks{background:var(--bubble);border:1px solid var(--border);border-radius:16px;padding:18px 22px;margin-top:14px}
.asks h2{font-size:12.5px;font-weight:650;color:var(--blue);letter-spacing:.04em;margin-bottom:10px!important}
.asks ol{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.asks li{display:flex;gap:10px;align-items:flex-start}
.asks li i{margin-top:2px}
.asks li p{display:flex;flex-direction:column;gap:1px}
.asks li b{font-weight:600}
.asks li span{font-size:12.5px;color:var(--faint)}
.rp .noask,.rp .asks:has(>h2 + p.noask:last-child){
  color:var(--muted);font-size:13px;padding:6px 0;margin:0;background:none;border:0
}
.rp .asks:has(>h2 + p.noask:last-child){display:flex;align-items:baseline;gap:8px}
.rp .asks:has(>h2 + p.noask:last-child)>:is(h2,p){margin:0!important;padding:0}
.rp .noask::before{content:"";display:inline-block;width:.44em;height:.44em;border-radius:50%;background:var(--green);margin-inline-end:.55em;vertical-align:.12em}
.rp .asks:has(>h2 + p.noask:last-child)::before{content:none}
.rp-foot{font-size:12px;color:var(--faint);padding:8px 2px 0;border-top:1px solid var(--line);margin-top:16px}

@container page (max-width:680px){
  .rp{gap:15px;padding-inline:clamp(18px,3.1cqi,22px)}
  .overview dl>div{grid-template-columns:1fr;gap:2px}
  .plan{flex-direction:column;align-items:stretch;gap:6px}
  .pstep-wrap{display:flex}.parr{display:none}
}
@container report (max-width:720px){
  .cell{grid-column:span 12}
  .split-fig,.grid-3{grid-template-columns:minmax(0,1fr)}
  .kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@container report (max-width:480px){
  .grid-2{grid-template-columns:minmax(0,1fr)}
  .rp .vmore>div{display:grid;gap:2px}
}
@media print{
  :root{color-scheme:light}
  .rp{max-width:none;padding:0}
  .rp-tools{display:none}
  .blk,.verdict,.asks,.overview{break-inside:avoid}
  .sh{break-after:avoid}
}
details.more>.overview h2{display:none}

/* blocks */
.blk{margin:0;min-width:0;container:blk/inline-size;font-size:inherit}
.blk>*{margin:0}
.blk:where(:not(.plain,.blk-prose,.blk-callout,.blk-quote,.blk-sources,.blk-error)){background:var(--bubble);border:1px solid var(--border);border-radius:16px;padding:1.33em 1.47em}
.bh{display:flex;align-items:baseline;justify-content:space-between;gap:.8em;margin-bottom:1.07em}
.bh h3{font-size:1em;font-weight:600;line-height:1.4;margin:0}
.bh p{font-size:.833em;color:var(--faint);margin:0;flex:none;max-width:45%;text-align:right}
@container blk (max-width:420px){.bh{flex-direction:column;gap:.1em}.bh p{text-align:left;max-width:none}}
.sw{display:inline-block;width:.6em;height:.6em;border-radius:3px;background:var(--c);flex:none}
.legend{list-style:none;margin:-.4em 0 .9em;padding:0;display:flex;flex-wrap:wrap;gap:.3em 1.1em;font-size:.833em;color:var(--muted)}
.legend li{display:inline-flex;align-items:center;gap:.45em}
.dl{display:inline-flex;align-items:center;font-size:.8em;font-weight:650;color:var(--tone);background:color-mix(in srgb,var(--tone) 14%,transparent);border-radius:6px;padding:.05em .45em;font-variant-numeric:tabular-nums}
.dl.t-neutral{color:var(--muted)}
.segbar{display:flex;gap:3px;height:8px}
.segbar.lg{height:10px;margin-top:1.07em}
.seg{border-radius:5px;background:var(--tone);min-width:6px}
.verdict-line{margin-top:1em!important;padding-top:.85em;border-top:1px solid var(--line);font-size:.93em;color:var(--text);display:flex;gap:.6em;align-items:baseline}
.verdict-line b{flex:none;font-size:.85em;font-weight:650;color:var(--blue);letter-spacing:.04em}

/* prose / callout / quote / sources */
.blk-prose{color:var(--text)}
.blk-prose .md>*{margin:0 0 .6em}.blk-prose .md>*:last-child{margin-bottom:0}
.blk-prose ul,.blk-prose ol{padding-left:1.3em}
.blk-prose li{margin:.2em 0}
.blk-prose li::marker{color:var(--faint)}
.blk-prose strong{font-weight:650}
.blk-callout{display:flex;gap:.8em;align-items:flex-start;background:color-mix(in srgb,var(--tone) 8%,var(--bubble));border:1px solid color-mix(in srgb,var(--tone) 30%,var(--border));border-left:4px solid var(--tone);border-radius:14px;padding:.95em 1.2em}
.blk-callout .cg{font-style:normal;flex:none;width:1.4em;height:1.4em;border-radius:50%;background:var(--tone);color:var(--on-accent);font-size:.8em;font-weight:700;display:inline-flex;align-items:center;justify-content:center;margin-top:.15em}
.blk-callout .ct{font-weight:600;margin:0 0 .15em}
.blk-callout .cx{color:var(--muted);margin:0;font-size:.93em;line-height:1.6}
.blk-callout.t-neutral .cg{background:var(--muted)}
.blk-quote{border-left:3px solid var(--blue);padding:.2em 0 .2em 1.1em}
.blk-quote p{font-size:1.2em;font-weight:500;line-height:1.55}
.blk-quote footer{margin-top:.4em;font-size:.833em;color:var(--faint)}
.blk-sources{padding:.27em .27em 0}
.blk-sources h3{font-size:.833em;font-weight:600;color:var(--faint);letter-spacing:.04em;margin:0 0 .55em}
.blk-sources ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:.4em 1.6em}
.blk-sources li{font-size:.87em;color:var(--muted);display:flex;align-items:baseline;gap:.5em;min-width:0}
.blk-sources code{color:var(--text);font-size:.88em}
.blk-sources li{flex-wrap:wrap;gap:.25em .5em}
@container blk (max-width:560px){.blk-sources ul{grid-template-columns:1fr}}
.blk-error{border:1px dashed var(--error);border-radius:14px;padding:.9em 1.1em;background:color-mix(in srgb,var(--error) 6%,var(--bubble))}
.blk-error p{margin:0;display:flex;gap:.6em;align-items:baseline;flex-wrap:wrap}
.blk-error b{color:var(--error);font-weight:600}
.blk-error .em{font-size:.833em;color:var(--faint);margin-top:.3em}

/* kpi */
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(7em,1fr));gap:1em 1.2em;margin:0}
.kpi{display:flex;flex-direction:column;gap:.15em;min-width:0}
.kpi dd{margin:0}
.kpi dt{order:2;font-size:.833em;color:var(--faint)}
.kpi .kv{order:1;display:flex;align-items:baseline;gap:.25em}
.kpi .kv b{font-size:2em;font-weight:650;line-height:1.1;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.kpi .kv small{font-size:.93em;color:var(--muted);font-weight:500}
.kpi[class*=" t-"] .kv b{color:var(--tone)}
.kpi.t-neutral .kv b{color:var(--muted)}
.kpi .kd{order:3;display:flex;flex-wrap:wrap;gap:.4em;align-items:center;margin-top:.3em}
.kpi .tg{font-size:.8em;color:var(--faint)}
@container blk (max-width:520px){
  .blk-kpi .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .blk-kpi.n3 .kpis .kpi:first-child,.blk-kpi.n5 .kpis .kpi:first-child{grid-column:1/-1}
  .kpi .kv b{font-size:1.75em}
}

/* timeline */
.ev{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.ev li{display:grid;grid-template-columns:6.4em 1.2em minmax(0,1fr);gap:.2em .6em;position:relative;padding-bottom:.95em}
.ev li:last-child{padding-bottom:0}
.ev time{font-size:.833em;color:var(--faint);text-align:right;font-variant-numeric:tabular-nums;padding-top:.15em;white-space:nowrap}
.ev li>i{position:relative;display:flex;justify-content:center}
.ev li>i::before{content:"";width:.75em;height:.75em;border-radius:50%;background:var(--tone);margin-top:.35em;box-shadow:0 0 0 3px var(--bubble);z-index:1}
.ev li.t-none>i::before{background:var(--bubble);border:2px solid var(--unv)}
.ev li>i::after{content:"";position:absolute;top:.6em;bottom:-1.3em;left:50%;border-left:1.5px solid var(--line)}
.ev li:last-child>i::after{display:none}
.evl{font-weight:600;line-height:1.45;margin:0}
.evt{font-size:.87em;color:var(--muted);margin:.1em 0 0}
@container blk (max-width:420px){.ev li{grid-template-columns:1.2em minmax(0,1fr)}.ev time{grid-column:2;text-align:left;order:-1;padding:0}.ev li>i{grid-row:1/span 3;grid-column:1}}

/* native flowchart SVG (generated by \`--diagram\` or \`data-diagram\`) */
.fl-wrap,.sq-wrap{display:flex;overflow-x:auto;padding-block:3px}
:is(.fl-wrap,.sq-wrap) > svg{
  flex:none;width:auto;height:auto;max-width:none;margin-inline:auto
}
:is(.fl-wrap,.sq-wrap) > svg:focus-visible{outline-offset:-2px}
/* table + steps */
.tbl-scroll{overflow-x:auto;border:1px solid var(--border);border-radius:9px;background:var(--bubble)}
.tbl{width:100%;border-collapse:collapse;font-size:.93em;font-variant-numeric:tabular-nums}
.tbl th,.tbl td{text-align:left;vertical-align:top;padding:.65em .85em;border-top:1px solid var(--line)}
.tbl thead th{border-top:0;background:var(--inset);font-size:.89em;font-weight:650;color:var(--muted)}
.tbl tbody tr:hover>*{background:var(--hover)}
.tbl tbody th{font-weight:600}
.tbl .r{text-align:right;font-variant-numeric:tabular-nums}
.tbl .c{text-align:center}
.tbl tr.hi>*{background:color-mix(in srgb,var(--blue) 9%,transparent)}

.cell-s{display:inline-flex;align-items:baseline;gap:.45em;color:var(--text)}
.cell-s i{flex:none;width:.55em;height:.55em;border-radius:50%;background:var(--tone);transform:translateY(-.05em)}
.stp{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(11em,1fr));gap:.8em}
.stp li{display:flex;gap:.65em;align-items:flex-start;background:var(--hover);border-radius:12px;padding:.75em .85em;position:relative}
.stp .n{font-style:normal;flex:none;width:1.45em;height:1.45em;border-radius:50%;background:var(--blue);color:var(--on-accent);font-size:.8em;font-weight:650;display:inline-flex;align-items:center;justify-content:center;margin-top:.1em}
.stp li.s-done .n{background:var(--green)}.stp li.s-blocked .n{background:var(--error)}
.stp .st{display:flex;flex-wrap:wrap;gap:.4em;align-items:center;font-weight:600;font-size:.93em;margin:0;line-height:1.4}
.stp .st .pill{font-size:.75em;padding:0 .5em}
.stp .sx{font-size:.85em;color:var(--muted);margin:.15em 0 0;line-height:1.45}
.stp.compact li{padding:.5em .8em}
@container blk (max-width:460px){.stp{grid-template-columns:minmax(0,1fr)}}

/* image */
.im{position:relative;line-height:0;max-width:min(100%,40em);margin:0 auto}
.im img{width:100%;height:auto;border-radius:10px;border:1px solid var(--border)}
.ia{position:absolute;transform:translate(-50%,-50%);width:1.6em;height:1.6em;border-radius:50%;background:var(--orange);color:var(--on-accent);font-size:.8em;font-weight:700;line-height:1.6em;text-align:center;box-shadow:0 0 0 3px color-mix(in srgb,var(--orange) 35%,transparent)}
.blk-image figcaption{margin-top:.75em;font-size:.87em;color:var(--muted)}
.blk-image figcaption ol{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:.3em 1.2em}
.blk-image figcaption li{display:flex;gap:.45em;align-items:center}
.blk-image figcaption li i{font-style:normal;width:1.45em;height:1.45em;border-radius:50%;background:var(--orange);color:var(--on-accent);font-size:.8em;font-weight:700;display:inline-flex;align-items:center;justify-content:center}
.blk-image figcaption p{margin:.4em 0 0}

/* glossary */
.blk-glossary dl{margin:0;display:flex;flex-direction:column;gap:.55em}
.blk-glossary .gi{display:grid;grid-template-columns:minmax(4.5em,max-content) 1fr;gap:.2em .9em;align-items:baseline}
.blk-glossary dt{font-weight:650;color:var(--text)}
.blk-glossary dd{margin:0;color:var(--muted);line-height:1.6}
@container blk (max-width:560px){.blk-glossary .gi{grid-template-columns:1fr}}

/* figure: matplotlib chart (light + dark PNG) and click-to-zoom lightbox */
.fg{margin:0 auto;cursor:zoom-in}
.fg img,.fg svg,.lb-fig svg{display:block;width:100%;height:auto;max-width:100%}
.fg .fg-d{display:none}
.fg,.lb-fig{--orange:var(--orange-chart)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .fg-l{display:none}:root:not([data-theme="light"]) .fg .fg-d{display:block}}
:root[data-theme="dark"] .fg-l{display:none}:root[data-theme="dark"] .fg .fg-d{display:block}
.blk-figure figcaption{margin-top:.6em;font-size:.9em;color:var(--muted);line-height:1.6}
.blk-figure figcaption p{margin:0}
.blk-figure .fg-miss{margin-top:.3em!important;color:var(--orange);font-weight:600}
.blk-figure .fg-none{color:var(--faint)}

.rp .figure-card{
  margin:0;min-width:0;padding:var(--pad);background:var(--bubble);border:1px solid var(--border);
  border-radius:12px
}
.rp .figure-wide{
  --figure-span:min(1200px,calc(100vw - 36px));
  width:var(--figure-span);
  margin-inline:calc((100% - var(--figure-span))/2);
  padding-inline:clamp(8px,1.25vw,16px)
}
@media print{
  .rp .figure-wide{width:100%;margin-inline:0}
  .figure-wide .fl-wrap>svg{width:100%;height:auto}
}
.figure-card .fg{border-radius:8px}
.figure-card figcaption{margin-top:10px;color:var(--muted);font-size:13px;line-height:1.65}

[data-zoom]{cursor:zoom-in}
[data-zoom]:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.lb{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:2vmin;background:rgba(0,0,0,.94);cursor:zoom-out;outline:none;overflow:hidden;touch-action:none;overscroll-behavior:contain}
.lb .lb-fig{display:block;width:auto;height:auto;max-width:100%;max-height:100%;object-fit:contain;border:0;border-radius:6px;background:var(--bubble);color:var(--text);cursor:zoom-in;transform-origin:0 0;user-select:none;-webkit-user-select:none;-webkit-user-drag:none}
.lb .lb-fig img{-webkit-user-drag:none}
.lb.zoomed .lb-fig{cursor:grab}
.lb.dragging .lb-fig{cursor:grabbing}
.lb-bar{position:fixed;top:10px;right:12px;display:flex;align-items:center;gap:6px;z-index:1;padding:3px 3px 3px 10px;border-radius:11px;background:rgba(0,0,0,.6)}
.lb-bar output{min-width:3.5em;text-align:right;font-size:12px;color:rgba(255,255,255,.75);font-variant-numeric:tabular-nums}
.lb-bar .lb-x{width:30px;height:30px;border:0;border-radius:8px;background:rgba(255,255,255,.14);color:rgba(255,255,255,.85);font:inherit;font-size:14px;cursor:pointer}
.lb-bar .lb-x:hover,.lb-bar .lb-x:focus-visible{background:rgba(255,255,255,.26);outline:none}
.lb svg.lb-fig{width:92vw;height:90vh;padding:2vmin;box-sizing:border-box}
.lb .fg.lb-fig{box-sizing:border-box;width:92vw;height:90vh;max-width:none;max-height:none;padding:2vmin;display:flex;align-items:center;justify-content:center}
.lb .fg.lb-fig svg{width:100%;height:100%;max-width:100%;max-height:100%}
.lb .fg.lb-fig img{width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain}

/* Offline math: center short equations and keep the start reachable when a long one scrolls. */
/*KATEX_CSS*/
.math-error{color:var(--muted);font:.92em var(--mono);text-decoration:underline dotted;text-underline-offset:.2em}
.rpt .katex{font-size:1.08em}
.rpt .katex-display{
  margin:0;max-width:100%;overflow-x:auto;overflow-y:hidden;padding:.36em 0;color:var(--text)
}
.rpt .katex-display > .katex{
  width:max-content;min-width:100%;padding:.16em .3em;font-size:1.21em
}
</style>
<div class="rpt">
{{BODY}}
</div>
<!--LIGHTBOX_SCRIPT-->

<template id="report-controls">
  <div class="rp-controls" role="group">
    <button type="button" data-fold title="展開全部" aria-label="展開全部">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 9 4-4 4 4m-8 6 4 4 4-4"/></svg>
    </button>
    <button type="button" data-theme-switch title="深色模式" aria-label="深色模式" aria-pressed="false">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 15a8 8 0 0 1-11-11 8.5 8.5 0 1 0 11 11Z"/></svg>
    </button>
  </div>
</template>
<script>
(() => {
  const root = document.documentElement;
  const report = document.querySelector('.rpt > .rp');
  const header = report?.querySelector('.rp-head');
  if (!header) return;
  const language = (report.lang || root.lang).toLowerCase();
  const zh = language.startsWith('zh');
  const toolbar = header.querySelector('.rp-tools') || header.appendChild(document.createElement('div'));
  toolbar.classList.add('rp-tools');
  toolbar.append(document.querySelector('template#report-controls').content.cloneNode(true));
  const controls = toolbar.querySelector('.rp-controls');
  controls.setAttribute('aria-label', zh ? '報告檢視' : 'Report view');
  const folds = [...report.querySelectorAll('details')];
  const fold = controls.querySelector('[data-fold]');
  const syncFold = () => {
    const allOpen = folds.every(detail => detail.open);
    const label = allOpen ? (zh ? '收合全部' : 'Collapse all') : (zh ? '展開全部' : 'Expand all');
    fold.title = label;
    fold.setAttribute('aria-label', label);
    fold.querySelector('path').setAttribute('d', allOpen ? 'm8 6 4 4 4-4m-8 12 4-4 4 4' : 'm8 9 4-4 4 4m-8 6 4 4 4-4');
  };
  if (folds.length) {
    fold.addEventListener('click', () => {
      const open = folds.some(detail => !detail.open);
      folds.forEach(detail => { detail.open = open; });
      syncFold();
    });
    folds.forEach(detail => detail.addEventListener('toggle', syncFold));
    syncFold();
  } else {
    fold.hidden = true;
  }
  const theme = controls.querySelector('[data-theme-switch]');
  const system = matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => root.dataset.theme ? root.dataset.theme === 'dark' : system.matches;
  const syncTheme = () => {
    theme.title = zh ? '深色模式' : 'Dark mode';
    theme.setAttribute('aria-label', theme.title);
    theme.setAttribute('aria-pressed', String(isDark()));
  };
  theme.addEventListener('click', () => {
    root.dataset.theme = isDark() ? 'light' : 'dark';
    syncTheme();
  });
  system.addEventListener('change', syncTheme);
  syncTheme();
})();
</script>
`
