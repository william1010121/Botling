// R19 acceptance screenshots of Settings → Satellites. Run only with the dependency Electron binary:
//   electron test/manual/capture-satellites-settings.cjs <preview dir> <output dir>
// A hidden window (show:false; never focused), a disposable profile, no app/core/engine startup. The preview dir holds
// the bundled satellites-settings-preview.tsx, the built out/renderer/styles.css and one HTML page per mode and language.
const { app, BrowserWindow } = require("electron");
const { writeFileSync, mkdirSync } = require("node:fs");
const { resolve, join } = require("node:path");
const [dirArg, outArg] = process.argv.slice(2);
const directory = resolve(dirArg), output = resolve(outArg);
mkdirSync(output, { recursive: true });
app.setPath("userData", join(directory, "electron-profile"));
app.dock?.hide();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 760, show: false, enableLargerThanScreen: true, paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } });
  const manifest = [];
  const js = (code) => win.webContents.executeJavaScript(code);
  const capture = async (name, note, state) => {
    await wait(150);
    const picture = await win.webContents.capturePage();
    writeFileSync(join(output, name), picture.toPNG());
    manifest.push({ file: join(output, name), note, state, size: picture.getSize(), viewport: win.getContentSize() });
  };
  const load = async (page, width = 1100) => {
    win.setContentSize(width, 760);
    await win.loadFile(join(directory, page));
    await js(`document.fonts.ready.then(() => new Promise((r) => { const t = () => document.querySelector('.satellite-row, .settings-row') ? r() : setTimeout(t, 30); t(); }))`);
  };
  const facts = () => js(`({
    rows: document.querySelectorAll('.satellite-row').length,
    lines: [...document.querySelectorAll('.satellite-row .satellite-line')].map((e) => e.textContent),
    command: document.querySelector('.satellite-command code')?.textContent ?? null,
    overflowX: document.querySelector('.settings-body').scrollWidth > document.querySelector('.settings-body').clientWidth,
    textBadges: [...document.querySelectorAll('.satellite-engines')].map((e) => e.textContent.trim()).filter(Boolean),
    noApprovalLine: document.querySelector('.satellites-group .settings-note')?.textContent ?? null,
  })`);
  try {
    await load("full-zh-Hant.html");
    const zh = await facts();
    if (zh.rows !== 7 || zh.lines.some((line) => !line.trim()) || zh.overflowX || zh.textBadges.length || !zh.command) throw Error(JSON.stringify(zh));
    await capture("01-satellites-dark-1100-zh-Hant.png", "Settings → Satellites, dark, 1100 px, zh-Hant: one row per state (live, setting up 3/6, linger with its command, host key, diverged, needs update waiting for 2 workers, not set up)", zh);
    await js(`document.querySelector('.settings-body').scrollTop = 100000`);
    await capture("02-satellites-dark-1100-zh-Hant-lower.png", "The same page scrolled down: the last rows and the plain no-approval line", null);
    // Double press (L-007): two clicks in the same tick on one satellite's set-up button send one satellites.setup.
    const double = await js(`(async () => {
      window.satelliteCalls.length = 0;
      const button = document.querySelector('button[aria-label="設定 spare"]');
      button.click(); button.click();
      await new Promise((r) => setTimeout(r, 50));
      const disabledInFlight = button.disabled;
      button.click();
      await new Promise((r) => setTimeout(r, 700));
      return { sent: window.satelliteCalls.filter((c) => c.type === 'satellites.setup').length, disabledInFlight };
    })()`);
    if (double.sent !== 1 || !double.disabledInFlight) throw Error("double press: " + JSON.stringify(double));
    manifest.push({ check: "double press on set up (L-007)", result: double });
    await js(`document.querySelector('.settings-body').scrollTop = 0; document.querySelector('button[aria-label="加入衛星機"]').click()`);
    await wait(100);
    await js(`(() => { const s = document.querySelector('select[aria-label="SSH 別名"]'); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(s, 'pi4'); s.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('button[aria-label="加入資料夾"]').click(); })()`);
    await wait(100);
    await js(`document.querySelector('.settings-body').scrollTop = 100000`);
    await capture("03-satellites-add-form-dark-1100-zh-Hant.png", "Add a satellite: alias picker (current value + ▾), name, allowed folders with + and ×, Add/Cancel", null);
    await load("full-zh-Hant.html", 1440);
    await capture("04-satellites-dark-1440-zh-Hant.png", "The same page in a 1440 px window (the sheet keeps its 980 px width)", await facts());
    await load("full-en.html");
    const en = await facts();
    if (en.rows !== 7 || en.lines.some((line) => !line.trim()) || en.overflowX) throw Error(JSON.stringify(en));
    await capture("05-satellites-dark-1100-en.png", "English, dark, 1100 px", en);
    await load("empty-zh-Hant.html");
    await capture("06-satellites-empty-dark-1100-zh-Hant.png", "No satellites yet: the empty row and the + action", null);
    writeFileSync(join(output, "screenshots.json"), JSON.stringify({ environment: `Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; hidden window, isolated fixture page`, manifest }, null, 1));
    console.log(JSON.stringify({ ok: true, images: manifest.filter((m) => m.file).length, double }));
  } finally { win.destroy(); app.quit(); }
}).catch((error) => { console.error(error); app.exit(1); });
