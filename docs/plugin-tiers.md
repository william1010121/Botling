# Built-in Plugin & Distributed Surface Tiers

Botling ships **17** built-in plugins under `desktop/builtin-plugins/` plus one cross-machine surface (the SSH-managed remote `botlingd`). To keep verification, UI polish, and maintenance cost proportional to daily product value, every built-in plugin and distributed surface is assigned to **Tier 1 (Active Core)** or **Tier 2 (Maintenance-Frozen)**.

Updated 2026-12-01 for Botling 4.0.0 (architecture review): the SSH-managed remote `botlingd` is Tier 1, and the stale distributed rows are gone (see below). Updated 2026-12-15: the former report plugin was removed from the app (research tickets write free-form offline HTML; the chat diagram worker and chart code it shared with the chat now live in `desktop/src/chat-visual/`). Updated 2026-12-24: `botling.whiteboard` (the main bot's Whiteboard tab and the `<whiteboard>` picture tag) was removed at the owner's request; its stored data stays on disk.

## Tier 1 — Active Core (8 built-in plugins + the SSH-managed remote server)

Actively maintained, refined, and evolved alongside the Botling core.

### Core interactive plugins (6)
| Plugin | Scope |
|---|---|
| `botling.tickets` | Project research tickets (one ticket, one report: questions with one-line answers citing report sections, sub-tickets), worker progress, and offline HTML reports. |
| `botling.note` | Per-bot structured Note tab (`.bot/note.md`, `note.db`, cells/branches/routes, `note` skill). |
| `botling.board` | Pinned component chips above composer, floating pins, and card pin/refresh toolbar. |
| `botling.cards` | Built-in chat card templates (`網頁預覽卡片` web preview card). |
| `botling.catchup` | Unread chat summaries and catch-up decorations. |
| `botling.routines` | Chat header Routines popover (list, pause, resume, cancel schedules). |

### Lightweight rule / skill / command manifests (2)
| Plugin | Scope |
|---|---|
| `botling.orchestration` | Default orchestration rule manifest (`rules.json`). |
| `botling.design` | Lightweight `/design` slash command manifest. |

### Cross-machine surface (Tier 1, remote server only)
| Surface | Scope |
|---|---|
| SSH-managed remote `botlingd` | The Mac's `botlingd` (the primary) installs the same-version `botlingd` on Linux machines the user owns over SSH, runs it there as a service, and starts workers on them through `app_handoff` `host` (user decisions 2026-12-01: real cross-machine use with no Tailscale; 2026-12-15: design P, satellites run workers only). Design: `docs/remote-server-ssh.md`. Only this surface moves back to Tier 1; the stacks below stay out. |

### Local entry point for other apps (Tier 1, core, loopback only)
| Surface | Scope |
|---|---|
| Gemini app connection (`desktop/src/core/outside-mcp/`) | A Streamable-HTTP MCP endpoint on `127.0.0.1` that offers `html_preview` and `html_render` to the Gemini Mac app's Local MCP (through the stdio shim `~/.local/bin/botling-html-mcp`) and to Gemini CLI. Approved by the owner on 2026-12-15 by asking for the feature. Always ready while Botling runs (no switch; Settings → Engine setup → Gemini app shows the command and output folder). Bearer token, Host must be this listener, any Origin refused. It is not a revival of the removed HTTPS bridge: nothing listens beyond this Mac. Design and limits: `docs/gemini-html-mcp.md`. |

## Tier 2 — Maintenance-Frozen (9 built-in plugins)

Keep building cleanly and passing existing tests. **Severe regression and security bugfixes only — no new features, no cross-app UI micro-tuning, and no new core/shell hooks added solely for Tier 2.**

### Frozen built-in plugins (9)
| Plugin | Scope |
|---|---|
| `botling.pin-area` | Pin 區 task card strip above chat. |
| `botling.git` | App-managed git worktrees panel and Worktrees settings page. (`ReviewView` and the host's `review.*` are still in the tree but not shown: the Review tab was removed from the header.) |
| `botling.terminal` | Bottom-panel `node-pty` / xterm.js terminal. |
| `botling.component-studio` | `<suggest-component>` studio workflow with Maintainer. |
| `botling.dev` | Botling self-development tools (`<install-build>`, `<app-screenshot/>`). |
| `botling.usage` | Quota rings in quick settings and Settings → Usage page. |
| `botling.chat-extras` | Image gallery, long-message fold, and long-paste chip. |
| `botling.deps` | Read-only Plugin dependencies & App features board. |
| `ccb-latex` | KaTeX math typesetting and composer formula preview. |

Note (code health check, 2026-12-15): `botling.pin-area` (38 commits) and `botling.dev` (32 commits) were changed far more in the last 30 days than rule 2 allows for a frozen plugin. Moving them to Tier 1 or freezing them for real is waiting for the owner (rule 3); until then they stay listed here.

### Removed and obsolete distributed surfaces (not Tier 1 or Tier 2)
The stack was removed on 2026-11-27 and is **not** revived by the Tier 1 move above.

| Surface | Status |
|---|---|
| Mobile relay, phone bridge, HTTPS bridge, relay-based machines | Removed (`desktop/src/mobile-bridge/`, `desktop/src/mobile-relay/`, and the old `relay/`). `docs/mobile-relay.md` is history. |
| Remote workers over ssh or relay (`botling-agent`) | Removed (the old `desktop/src/remote/`). `docs/remote-workers.md` is history. |
| Peer file fetch (`app_fetch`) | Removed (`desktop/src/protocol/fetch.ts`, `desktop/src/server/fetch/` no longer exist). |

`relay/` and `desktop/src/remote/` exist again since 2026-12-14, but they hold **Remote v1** (a phone or second computer on the user's own relay), not the removed stack: off by default, verified only locally, and needing its own review before any real deployment (`docs/remote-v1.md`). It is not assigned to Tier 1 or Tier 2 yet (rule 3).

Mobile over public HTTPS is a possible phase 2 of the remote server and needs its own security review first (`docs/remote-server-ssh.md`). Until that review is accepted it is not Tier 1.

## Plugin split-out plan

The plugin library catalog (`catalog.ts`) lists several built-ins as "once built in", while this tree still ships all 17, so two copies of some sources exist. Plugins call into the app by relative imports (`Web/src`, `Web/host/src`, `desktop/src`), so a plugin that leaves the repo takes a vendored copy of that code with it.

- **Split out first** (small, Tier 2, rarely changed, little vendored code): `botling.deps`, `botling.usage`. They prove the catalog flow.
- **Wait for the plugin SDK** (`@botling/plugin-sdk`, skeleton in `desktop/plugin-sdk` (P14a)): `botling.catchup`, `botling.cards` (Tier 1, changing daily; splitting them now means every change touches two repos), and `botling.pin-area`, `botling.chat-extras`, `ccb-latex` (large vendored copies). They move when the SDK has cut the vendored copy to close to nothing.
- **Stay built in:** `botling.tickets`, `botling.note`, `botling.board`, `botling.routines`, `botling.orchestration`, `botling.design`, and the Tier 2 plugins not named above (`botling.git`, `botling.terminal`, `botling.component-studio`, `botling.dev`) until someone decides otherwise.

## Governance Rules

Each rule ends with a tag naming how it is checked (`doc-claims` lint rule): `[check: …]` a lint rule or test, `[review]` only a reviewer can check it, `[aspiration]` no check yet.

<!-- rules -->
1. **Tier 1 changes:** Normal feature work, UX iteration, and refactoring follow `docs/code-standards.md`, `docs/ui-design-rules.md`, and `docs/engine-contract.md`. [review]
2. **Tier 2 changes:** [review]
   - **Allowed:** Fixes for build breakage, crashes, data loss, security/permission regressions, or API breaks caused by core/Tier 1 updates.
   - **Not allowed:** New user-facing features, new settings/knobs, speculative refactors, or cross-app CSS/layout micro-tuning.
   - **Build & test health:** Tier 2 plugins stay in `build:plugins` and existing tests must stay green; do not let Tier 2 rot into a broken build.
3. **Re-tiering:** Moving a plugin or surface between Tier 1 and Tier 2 requires explicit owner confirmation. The 2026-12-01 moves (the former report plugin listed as core-interactive, the SSH-managed remote `botlingd` to Tier 1) were confirmed by the owner; the report plugin was removed on 2026-12-15 at the owner's request. [review]
<!-- /rules -->
