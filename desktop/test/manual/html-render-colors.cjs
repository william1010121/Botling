// Run with node desktop/test/manual/html-render-colors.cjs [screenshot-directory].
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { _electron: electron } = require('playwright');
const { createJiti } = require('jiti');

const root = resolve(__dirname, '../../..');
const { attachHtmlRender, readHtmlRender } = createJiti(__filename)('../../src/core/app-tools/html-render.ts');
const directory = mkdtempSync(join(tmpdir(), 'html-render-colors-'));
const output = process.argv[2] && resolve(process.argv[2]);

// The original transparent chart from the reported chat.
const html = `<style>:root{color-scheme:light dark;--ink:#21334b;--bar:#3066a1}
@media(prefers-color-scheme:dark){:root{--ink:#ebf1fa;--bar:#88baff}}
body{margin:0;padding:8px}svg{display:block;width:100%;max-width:480px;height:auto}
text{fill:var(--ink);font:16px system-ui}rect{fill:var(--bar)}</style>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 80" role="img" aria-label="示例件數，甲 10 件，乙 20 件"><text x="4" y="25">甲</text><rect x="38" y="9" width="115" height="20" rx="3"></rect><text x="162" y="25">10 件</text><text x="4" y="62">乙</text><rect x="38" y="46" width="230" height="20" rx="3"></rect><text x="277" y="62">20 件</text></svg>`;

async function verify() {
  const id = 'chart-message';
  const ref = attachHtmlRender(directory, id, [], { title: '示例件數', requestId: 'd0907feb-481a-48d3-b9a9-4f0b998c753a', html });
  const data = readHtmlRender(directory, id, ref.id);
  const message = { id, role: 'bot', text: '示例件數', htmlRenders: [ref] };
  buildSync({ stdin: { resolveDir: root, contents: `
    import { botBody } from './Web/src/message-body';
    import { setHtmlRenderCard } from './Web/src/html-render-card';
    import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from './desktop/src/contract/html-render';
    import './desktop/src/renderer/theme';
    import './Web/src/chat.css';
    import './desktop/src/renderer/chat-frame/frame.css';
    setHtmlRenderCard(HTML_RENDER_COMPONENT, HTML_RENDER_INFO, async () => ${JSON.stringify(data)});
    document.querySelector('main').append(botBody(${JSON.stringify(message)}, {}, 'bot'));
  ` }, bundle: true, outfile: join(directory, 'chat.js'), loader: { '.woff2': 'dataurl' } });
  writeFileSync(join(directory, 'chat.html'), '<!doctype html><html data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="chat.css"><main></main><script src="chat.js"></script></html>');
  const main = join(directory, 'main.cjs');
  writeFileSync(main, `const {app, BrowserWindow} = require('electron');
    app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
    app.whenReady().then(() => {
      const win = new BrowserWindow({width:640,height:240,show:false,webPreferences:{backgroundThrottling:false}});
      win.loadFile(${JSON.stringify(join(directory, 'chat.html'))});
    });`);
  const app = await electron.launch({ args: [main], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
  try {
    const page = await app.firstWindow();
    const card = page.locator('.ic-card.component');
    const chart = card.frameLocator('iframe').frameLocator('iframe');
    await chart.locator('text').first().waitFor();
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      const ink = theme === 'light' ? 'rgb(33, 51, 75)' : 'rgb(235, 241, 250)';
      const bar = theme === 'light' ? 'rgb(48, 102, 161)' : 'rgb(136, 186, 255)';
      await chart.locator('text').first().evaluate((node, ink) => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Chart palette did not switch')), 3000);
        function check() {
          if (getComputedStyle(node).fill !== ink) { requestAnimationFrame(check); return; }
          clearTimeout(timeout);
          resolve();
        }
        check();
      }), ink);
      assert.deepEqual(await chart.locator('text').allTextContents(), ['甲', '10 件', '乙', '20 件']);
      assert.equal(await chart.locator('rect').first().evaluate(el => getComputedStyle(el).fill), bar);
      const expected = await card.evaluate(el => getComputedStyle(el).backgroundColor);
      const png = await card.screenshot();
      if (output) {
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, theme + '.png'), png);
      }
      // Transparent SVG and iframe backgrounds must composite onto the chat card.
      const actual = await app.evaluate(({ nativeImage }, encoded) => {
        const image = nativeImage.createFromBuffer(Buffer.from(encoded, 'base64'));
        const { width, height } = image.getSize();
        const [b, g, r] = image.crop({ x: width - 20, y: Math.floor(height / 2), width: 1, height: 1 }).toBitmap();
        return 'rgb(' + [r, g, b].join(', ') + ')';
      }, png.toString('base64'));
      console.log({ theme, ink, bar, background: actual, expected });
      assert.equal(actual, expected);
    }
  } finally { await app.close(); }
}

verify().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => rmSync(directory, { recursive: true, force: true }));
