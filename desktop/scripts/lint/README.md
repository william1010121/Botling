# Mechanical checks (`npm run lint`)

`check.mjs` runs every module in `rules/` over `git ls-files`, compares the counts with `baseline.json` and prints only
regressions (`file:line rule message`). `npm run lint:update` lowers the baseline (it refuses to raise a number).
`node scripts/lint/check.mjs --list <rule>` prints every finding of one rule.
Self-test of the wiring rules (no vitest, no product code run): `node --test scripts/lint/rules.test.mjs`.

## Rule families

| Family | Rules | Baseline |
|---|---|---|
| Ratchets (counts only go down) | `layer-imports`, `sqlite-single-entry`, `engine-name-ratchet`, `any-ratchet`, `file-size`, `test-hygiene`, `effect-boundary`, `dead-deps`, `risky-apis`, `startup-imports`, `page-no-node`, `cron-single-parser`, `hub-members`, `plugin-name-literals`, `state-file-reads`, `raw-rename`, `swallowed-catch`, `inner-html`, `hex-colors`, `wire-message-count` | per key in `baseline.json` |
| Wiring (an invariant that must hold; a finding is a regression at once) | `renderer-wiring`, `main-wiring`, `app-wiring`, `file-url`, `pure-files`, `bot-set-accessor` | none today (all hold) |
| Documents and ledgers (a finding fails at once; a pending one only prints) | `migrations` (`docs/migrations.md` ledger: old-form counts only go down), `doc-claims` (every rule in a contract doc's `<!-- rules -->` region carries `[check: …]`, `[review]` or `[aspiration]`; tags and backticked paths must exist; `node scripts/lint/rules/doc-claims.mjs` prints "rules with a check / all rules"; self-test `node --test scripts/lint/doc-claims.test.mjs`) | `migrations.json` (migrations); none (doc-claims) |

The wiring rules replace source-text assertions that tests used to make (T2a/T2b "Move to lint"). Each check is a precise
text match on comment-stripped source (`lib.mjs` `stripComments`), keyed by the check name:

- `renderer-wiring`: `chat-answer-single`, `approve-route-single`, `no-fetch-fe-manifest`, `no-chat-standin`, `renderer-no-css-import`,
  `ui-zoom-first`, `chat-iframe-allow`, `discuss-wiring`, `chat-style-wired`, `chat-regather`, `bot-settings-relay`, `column-order`,
  `browser-tab-address`, `chat-header-views`, `composer-bar-view`.
- `main-wiring`: `hidden-app-first`, `settings-after-core-start`, `paint-chain`, `traffic-light`, `harden-owned`, `window-show-false`,
  `main-v3-electron-free`, `startup-plan-input`, `startup-before-ready`, `startup-secure-scheme`.
- `app-wiring`: `md-link-preview`, `note-dock`, `plugin-host-status`, `report-viewer-bubble`, `workers-header`, `chat-style-row`.
- `file-url`: `file-mention` (allowlist in the rule), `chat-csp`. `pure-files`: browser-safe files import no Node.

Checks on the app page look at `App.tsx` and `renderer/app/*` together, and checks on main's link code at `main/main.ts`
and `main/commands/*`, so the F2 / F3 splits do not need a rule change. A file a check is anchored to that disappears
is a finding too: update the rule to the new place, do not delete the check.

## Pending (another card is moving that code)

A check listed in a rule's `PENDING` map (`{ key: "<card>" }`) is still run, but a finding is printed as
`file:line rule/key (pending <card>) message` and does not fail. Today: `renderer-wiring/discuss-order` and `chat-style-wired`
→ F4 (ChatFrame's order becomes behavior tests). The F3 entries (`main-wiring`, md-link) were dropped when F3 merged and the
checks held on the merged tree. When the card is merged, delete the map entry.

## Limits (text scan, not an AST)

- A match inside a string or a template counts; a regex literal containing `//` blanks the rest of its line in
  `stripComments`; a template literal is read to its closing backtick without looking at `${}` nesting.
- A differently formatted copy of the guarded code (line breaks inside a call, a renamed local) is not recognised: the
  rule fails and the fix is to update the pattern in the rule together with the code.
- `startup-imports` reads only the entry files (`server/botlingd*.ts`, `core/main.ts`, `main-v3/main.ts`): a new import
  inside a module they already import is not seen. `page-no-node` and `risky-apis` count text, so an HTML template that
  mentions `.innerHTML =` counts.
- `window-show-false` reads `main/main.ts` only (`main/browser-host.ts:401` also has a `new BrowserWindow` without `show: false`; whether that is intended was not decided, so it is not checked).
