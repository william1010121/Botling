// R16 acceptance screenshots of the satellite worker's host badge and offline state. Run only with the dependency Electron:
//   electron test/manual/capture-satellite-badge.cjs <preview dir> <output dir>
// A hidden window (show:false; never focused), a disposable profile, no app/core/engine startup. The preview dir holds chat-fixture.html (chat.html with host-stub.js, a no-op host bridge, before chat.js),
// states.json (from satellite-badge-states.ts), the built out/renderer chat page files, and rail-<lang>.html with the
// bundled satellite-badge-rail-preview.tsx and out/renderer/styles.css.
const { app, BrowserWindow, protocol } = require("electron");
// The chat page posts to its host at app://botling; registered as a standard scheme that origin is valid (nothing answers).
protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true } }]);
const { writeFileSync, readFileSync, mkdirSync } = require("node:fs");
const { resolve, join } = require("node:path");
const [dirArg, outArg] = process.argv.slice(2);
const directory = resolve(dirArg), output = resolve(outArg);
mkdirSync(output, { recursive: true });
app.setPath("userData", join(directory, "electron-profile"));
app.dock?.hide();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const states = JSON.parse(readFileSync(join(directory, "states.json"), "utf8"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 760, show: false, enableLargerThanScreen: true, paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } });
  const manifest = [];
  const js = (code) => win.webContents.executeJavaScript(code);
  const capture = async (name, note, facts) => {
    await wait(250);
    const picture = await win.webContents.capturePage();
    writeFileSync(join(output, name), picture.toPNG());
    manifest.push({ file: join(output, name), note, facts, size: picture.getSize(), viewport: win.getContentSize() });
  };
  const chat = async (state) => {
    await win.loadFile(join(directory, "chat-fixture.html"));
    await js(`new Promise((r) => { const t = () => window.ccb ? r() : setTimeout(t, 30); t(); })`);
    await js(`window.ccb.setState(${JSON.stringify(state)}); document.fonts.ready`);
  };
  try {
    for (const lang of ["zh-Hant", "en"]) {
      await chat(states.chat[lang]);
      const receipts = await js(`[...document.querySelectorAll('.subagent-card')].map((c) => ({ meta: c.querySelector('.subagent-meta')?.textContent, host: c.querySelector('.sat-host')?.className ?? null, title: c.querySelector('.sat-host')?.title ?? null }))`);
      if (receipts.length !== 4 || receipts.filter((r) => r.host).length !== 3) throw Error("receipts: " + JSON.stringify(receipts));
      await capture(`0${lang === "en" ? 2 : 1}-receipts-dark-1100-${lang}.png`, `Receipts in the bot's turn (${lang}): local worker (no badge), satellite live, offline (dot), and gone (ended run of a removed satellite)`, receipts);
      await chat(states.worker[lang]);
      const header = await js(`({ host: document.querySelector('#subagent-bar .sat-host')?.className ?? null, offline: document.querySelector('#subagent-bar .satellite-offline')?.textContent ?? null, text: document.getElementById('messages').textContent.length })`);
      if (!header.host || !header.offline || !header.text) throw Error("header: " + JSON.stringify(header));
      await capture(`0${lang === "en" ? 4 : 3}-worker-view-offline-dark-1100-${lang}.png`, `The satellite worker's own view while its satellite is offline (${lang}): host badge after the engine badge, the offline line; the transcript already shown stays`, header);
      await win.loadFile(join(directory, `rail-${lang}.html`));
      await js(`new Promise((r) => { const t = () => document.querySelector('.sat-badge') ? r() : setTimeout(t, 30); t(); })`);
      const rail = await js(`[...document.querySelectorAll('.sat-badge')].map((b) => b.className + ' | ' + b.getAttribute('aria-label'))`);
      if (rail.length !== 3) throw Error("rail: " + JSON.stringify(rail));
      await capture(`0${lang === "en" ? 6 : 5}-rail-rows-dark-1100-${lang}.png`, `Left column worker rows (${lang}): local, satellite live, offline, gone`, rail);
    }
    writeFileSync(join(output, "screenshots.json"), JSON.stringify({ environment: `Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; hidden window, isolated fixture pages, the built chat page and styles`, manifest }, null, 1));
    console.log(JSON.stringify({ ok: true, images: manifest.length }));
  } finally { win.destroy(); app.quit(); }
}).catch((error) => { console.error(error); app.exit(1); });
