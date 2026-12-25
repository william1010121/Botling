// Wiring that tests used to assert by reading source text (T2a/T2b "Move to lint"). Each check is a precise text/structure
// match on comment-stripped source, keyed `<check>`; a missing anchor file counts as a violation (a rename must update the
// rule, not silence it). Not an AST: a match inside a string or a differently formatted copy of the same code is not seen.
import { fileAt, groupOf, isTestFile, lineOf, makeResult, stripComments } from "../lib.mjs";

const R = "desktop/src/renderer/";
const CHAT_FRAME = `${R}chat-frame/ChatFrame.tsx`;
// ChatFrame.tsx checks on the order of its code: card F4 turns them into behavior tests; reported, not failing until then.
const PENDING = {
  "discuss-order": "F4",
  "chat-style-wired": "F4",
};
const CARD_ANSWER = `${R}chat-frame/card-answer.ts`;
// App.tsx and, once its hooks and regions move out (F2), the files in renderer/app/: checks on "the app page" look at the group.
const isAppPage = (p) => (p === `${R}App.tsx` || p.startsWith(`${R}app/`)) && !isTestFile(p) && /\.tsx?$/.test(p);
const rendererSources = (files) => files.filter((f) => f.path.startsWith(R) && !isTestFile(f.path) && /\.tsx?$/.test(f.path));

export default {
  id: "renderer-wiring",
  description: "renderer wiring that tests no longer read as text: card answers, FE manifest, ChatFrame regather/botSettings, discuss, iframe allow, ui-zoom, divider order, no css import",
  granular: true,
  run(files) {
    const r = makeResult();
    const fail = r.router(PENDING);
    const code = new Map();
    const stripped = (f) => {
      if (!code.has(f.path)) code.set(f.path, stripComments(f.text));
      return code.get(f.path);
    };
    // Anchor file: reported once when it is gone.
    const need = (key, p) => {
      const f = fileAt(files, p);
      if (!f) fail(key, p, 1, `${p} is gone; update this rule to the new place of the code it guards`);
      return f;
    };
    const lacks = (key, f, re, message) => {
      if (!re.test(stripped(f))) fail(key, f.path, 1, message);
    };

    // 1. A card answer is built in one place and routed by one approveRoute.
    const frame = need("chat-answer-single", CHAT_FRAME);
    const answerAt = (text) => /type:\s*"chat\.answer"/.exec(text);
    for (const f of rendererSources(files)) {
      const m = answerAt(stripped(f));
      if (m && f.path !== CARD_ANSWER) fail("chat-answer-single", f.path, lineOf(f.text, m.index), 'builds `type: "chat.answer"`; only chat-frame/card-answer.ts may (ChatFrame sends it through sendChatAnswer)');
    }
    const answer = need("chat-answer-single", CARD_ANSWER);
    if (answer && !answerAt(stripped(answer))) fail("chat-answer-single", CARD_ANSWER, 1, 'no longer builds `type: "chat.answer"`');
    if (frame) {
      lacks("chat-answer-single", frame, /chatAnswerCommand\(action, chat\?\.botId\)/, "ChatFrame no longer builds the answer with chatAnswerCommand(action, chat?.botId)");
      // onLost hands the typed words back to the chat page: a call without it, or with one that does nothing, loses them.
      lacks("chat-answer-single", frame, /sendChatAnswer\(command, \{ client, onError, onLost: \(\) => postToChat\(\{ botling: "answerFailed", botID: command\.botId, messageID: command\.messageId, words: typedWords\(command\) \}\) \}\)/, 'ChatFrame no longer sends the answer with sendChatAnswer(command, { client, onError, onLost }), onLost posting "answerFailed" with typedWords(command) to the chat page');
    }
    const routes = rendererSources(files).filter((f) => /function\s+approveRoute\b/.test(stripped(f)));
    for (const f of routes) if (f.path !== `${R}shell/approve-route.ts`) fail("approve-route-single", f.path, 1, "a second approveRoute: use shell/approve-route.ts");
    if (!routes.some((f) => f.path === `${R}shell/approve-route.ts`)) fail("approve-route-single", `${R}shell/approve-route.ts`, 1, "shell/approve-route.ts no longer defines approveRoute");
    if (answer) lacks("approve-route-single", answer, /from\s*["']\.\.\/shell\/approve-route["']/, "card-answer.ts must route through ../shell/approve-route");

    // 2. The window's CSP blocks fetch: the renderer reads the FE manifest the build embedded.
    for (const p of ["chat-frame/card-answer.ts", "chat-frame/ChatFrame.tsx", "plugins/chat/index.ts", "composer-quote.ts", "shell/inpage-host.ts"]) {
      const f = need("no-fetch-fe-manifest", R + p);
      if (f && /fetchFeManifest/.test(stripped(f))) fail("no-fetch-fe-manifest", f.path, lineOf(f.text, f.text.indexOf("fetchFeManifest")), "fetchFeManifest is for the browser page only; the desktop window reads embeddedFeManifest()");
    }
    const host = fileAt(files, `${R}shell/inpage-host.ts`);
    if (host) lacks("no-fetch-fe-manifest", host, /embeddedFeManifest\(\)/, "shell/inpage-host.ts must read embeddedFeManifest()");

    // 3. The `:chat` stand-in is gone.
    for (const p of ["renderer-kernel.ts", "composer-quote.ts"]) {
      const f = need("no-chat-standin", R + p);
      const m = f && /":chat"|CHAT_SURFACE/.exec(stripped(f));
      if (m) fail("no-chat-standin", f.path, lineOf(f.text, m.index), 'the ":chat" / CHAT_SURFACE stand-in is gone; do not bring it back');
    }

    // 4. esbuild would emit an unlinked renderer.css for a css import in the bundle.
    for (const f of rendererSources(files)) {
      const re = /(?:^|[\n;])\s*import\s*(?:[^"';]*?\bfrom\s*)?["'][^"']+\.css["']/g;
      for (let m = re.exec(stripped(f)); m; m = re.exec(stripped(f))) fail("renderer-no-css-import", f.path, lineOf(f.text, m.index + 1), "imports a .css file: styles are linked from index.html / tokens, esbuild would emit an unlinked renderer.css");
    }

    // 5. ui-zoom is imported before the root is created.
    const main = need("ui-zoom-first", `${R}main.tsx`);
    if (main) {
      const text = stripped(main);
      const zoom = text.search(/import\s+["']\.\/ui-zoom["']/);
      const root = text.indexOf("createRoot(");
      if (zoom === -1 || root === -1 || zoom > root) fail("ui-zoom-first", main.path, 1, 'import "./ui-zoom" must come before createRoot(');
    }

    // 6. Every iframe that loads the chat page carries the shared `allow` policy.
    for (const f of rendererSources(files)) {
      if (!f.path.endsWith(".tsx")) continue;
      const text = stripped(f);
      const re = /<iframe\b/g;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        const end = text.indexOf("/>", m.index);
        const tag = text.slice(m.index, end === -1 ? text.length : end);
        if (tag.includes("CHAT_PAGE") && !tag.includes("allow={CHAT_FRAME_ALLOW}")) fail("chat-iframe-allow", f.path, lineOf(f.text, m.index), "an <iframe> of CHAT_PAGE without allow={CHAT_FRAME_ALLOW} (fullscreen video needs it)");
      }
    }
    for (const p of [CHAT_FRAME, `${R}TakeoverPage.tsx`]) {
      const f = need("chat-iframe-allow", p);
      if (f && !/<iframe\b[^>]*CHAT_PAGE/.test(stripped(f))) fail("chat-iframe-allow", p, 1, "no <iframe> of CHAT_PAGE any more; update this rule");
    }

    // 7. /discuss rows run before the plugin commands' offered check; the close dialog is wired through discuss.ts.
    if (frame) {
      const text = stripped(frame);
      const run = text.search(/if \(runIfDiscuss\(via, action\.id, chat\?\.botId, client, store, onError\)\) return;/);
      const offered = text.indexOf("!offered(current, action.id, via, menu)");
      if (run === -1 || offered === -1 || run > offered) fail("discuss-order", frame.path, 1, "runIfDiscuss(...) must run before the !offered(current, action.id, via, menu) check");
      // 8. The chat page gets the bot's chat style.
      lacks("chat-style-wired", frame, /chatStyle:\s*chatStyleSetting\(current\.settings\)/, "ChatFrame must pass chatStyle: chatStyleSetting(current.settings) into chatState(...)");
    }
    need("discuss-wiring", `${R}App.tsx`);
    const app = groupOf(files, isAppPage);
    // Somewhere in the app page (App.tsx, or renderer/app/* after the split): the pattern must appear at least once.
    const inApp = (key, re, message) => {
      if (!app.some((g) => re.test(g.text))) fail(key, `${R}App.tsx`, 1, `${message} (looked in App.tsx and renderer/app/)`);
    };
    inApp("discuss-wiring", /<CloseSubBotDialog \{\.\.\.closeDialogProps\(closingSubBot,/, "the app page must draw <CloseSubBotDialog {...closeDialogProps(closingSubBot, ...)} />");
    inApp("discuss-wiring", /void confirmClose\(target, deleteFiles, \{ client, store, fail, setError, closeDialog:/, "the app page must confirm the close through confirmClose(target, deleteFiles, {...})");

    // 9. ChatFrame's "regather" action (the page's "make it a visual report"): the one chat.send to this chat's bot.
    if (frame) {
      const text = stripped(frame);
      const at = text.indexOf('case "regather"');
      if (at === -1) fail("chat-regather", frame.path, 1, 'ChatFrame has no case "regather"; update this rule or restore the action');
      else {
        const next = text.indexOf("\n        case ", at + 10);
        const body = text.slice(at, next === -1 ? text.length : next);
        const line = lineOf(frame.text, at);
        const must = [
          [/!action\.text\.trim\(\)/, "empty words must be refused (!action.text.trim())"],
          [/!paced\("regather"\)/, 'must be paced (!paced("regather"))'],
          [/type:\s*"chat\.send",\s*botId,\s*text:\s*action\.text\.slice\(0,\s*20_000\),\s*replyTo:\s*action\.messageID/, "must be one chat.send to this chat's bot, text capped at 20_000, replyTo the line"],
          [/result\.stoppedBy/, "a plugin-stopped message must be reported (result.stoppedBy)"],
          [/\.catch\(onError\)/, "a failed send must reach onError"],
          [/onSent\(\)/, "a sent message must call onSent()"],
        ];
        for (const [re, message] of must) if (!re.test(body)) fail("chat-regather", frame.path, line, `regather ${message}`);
        if (body.includes("chat.feedback")) fail("chat-regather", frame.path, line, "regather must not use the chat.feedback path");
      }

      // 10. The chat page's relay: the full-settings command is routed to the app, and a model change is validated.
      lacks("bot-settings-relay", frame, /"botSettings"/, 'ChatFrame\'s shellCommand list must include "botSettings"');
      lacks("bot-settings-relay", frame, /const change = composerModelChange\(action\.value\);\s*if \(!change\) throw new Error\('Invalid model setting'\);/, "ChatFrame must validate a model change: composerModelChange(action.value), throw 'Invalid model setting' when null");
    }
    inApp("bot-settings-relay", /\(event as CustomEvent\)\.detail === "botSettings"/, 'the app page must listen for the "botSettings" chat command');

    // 11. The column-layout fixture mirrors the app page / TaskDetails.tsx (dividers beside their columns).
    const marks = ['<ColumnDivider column="rail" />', '<RegionSlot region="main" />', '<ColumnDivider column="browser" />', "<BrowserPane bot={bot}", '<RegionSlot region="side" />'];
    const ordered = (text, list) => {
      const at = list.map((m) => text.indexOf(m));
      return at.every((n) => n !== -1) && at.every((n, i) => i === 0 || n > at[i - 1]);
    };
    if (!app.some((g) => ordered(g.text, marks))) fail("column-order", `${R}App.tsx`, 1, "one file of the app page (App.tsx or renderer/app/*) must draw: rail divider, main RegionSlot, browser divider, <BrowserPane, side RegionSlot, in that order (test/fixtures/column-layout/entry.tsx mirrors it)");
    inApp("column-order", /\{!railCollapsed && <ColumnDivider column="rail" \/>\}/, 'the rail divider must stay {!railCollapsed && <ColumnDivider column="rail" />}');
    inApp("column-order", /\{paneOpen && bot && !browserFull && <ColumnDivider column="browser" \/>\}/, 'the browser divider must stay {paneOpen && bot && !browserFull && <ColumnDivider column="browser" />}');
    const details = need("column-order", `${R}TaskDetails.tsx`);
    if (details) lacks("column-order", details, /\{!props\.collapsed && <ColumnDivider column="right" \/>\}<RightPanel \{\.\.\.props\} \/>/, "TaskDetails must draw {!props.collapsed && <ColumnDivider column=\"right\" />}<RightPanel {...props} />");
    const fixture = need("column-order", "desktop/test/fixtures/column-layout/entry.tsx");
    if (fixture) {
      const text = stripped(fixture);
      const order = [text.indexOf('<aside className="rail">'), text.indexOf('<ColumnDivider column="rail" />'), text.indexOf('<ColumnDivider column="browser" />'), text.indexOf("<BrowserPane bot={bot}"), text.indexOf('<ColumnDivider column="right" />')];
      if (order.some((n) => n === -1) || order.some((n, i) => i > 0 && n < order[i - 1])) fail("column-order", fixture.path, 1, "the fixture must draw aside.rail, rail divider, browser divider, <BrowserPane, right divider in App.tsx's order");
    }

    // 12. (F2) The browser pane's tab buttons are matched and clicked by the tab's address (browserTabAddress), never the bare tab URL.
    inApp("browser-tab-address", /<BrowserPane\b[\s\S]{0,1200}?tabActions=\{browserTabActions\(browserPlugins\(view\.plugins\),\s*browserTabAddress\(/, "<BrowserPane must get tabActions={browserTabActions(browserPlugins(view.plugins), browserTabAddress(...))}");
    inApp("browser-tab-address", /type: "plugins\.tabCommand"[^}]*url: browserTabAddress\(tab\)/, 'a tab action must send type: "plugins.tabCommand" with url: browserTabAddress(tab)');
    // 13. (F2) The chat header draws the plugins' header views; the composer bar's view comes from the one hook.
    inApp("chat-header-views", /<ChatHeaderViews client=\{client\} views=\{view\.plugins\?\.chatHeaderViews \?\? \[\]\}/, "the chat header must draw <ChatHeaderViews client={client} views={view.plugins?.chatHeaderViews ?? []}");
    inApp("composer-bar-view", /useComposerBarView\(view\.plugins, bot && !web \? bot : null\)/, "the app page must use useComposerBarView(view.plugins, bot && !web ? bot : null)");
    for (const g of app) {
      const at = g.text.indexOf("composerBarFor(");
      if (at !== -1) fail("composer-bar-view", g.path, lineOf(g.raw, at), "composerBarFor( is gone: the bar's view comes from useComposerBarView");
    }
    return r.done();
  },
};
