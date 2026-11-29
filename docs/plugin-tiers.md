# Built-in Plugin & Distributed Surface Tiers

Botling ships **18** built-in plugins under `desktop/builtin-plugins/` plus cross-machine distributed surfaces. To keep verification, UI polish, and maintenance cost proportional to daily product value, every built-in plugin and distributed surface is assigned to **Tier 1 (Active Core)** or **Tier 2 (Maintenance-Frozen)**.

## Tier 1 — Active Core (8 built-in plugins)

Actively maintained, refined, and evolved alongside Botling 3 core.

### Core interactive plugins (5)
| Plugin | Scope |
|---|---|
| `botling.note` | Per-bot structured Note tab (`.bot/note.md`, `note.db`, cells/branches/routes, `note` skill). |
| `botling.board` | Pinned component chips above composer, floating pins, and card pin/refresh toolbar. |
| `botling.cards` | Built-in chat card templates (`網頁預覽卡片` web preview card). |
| `botling.catchup` | Unread chat summaries and catch-up decorations. |
| `botling.routines` | Chat header Routines popover (list, pause, resume, cancel schedules). |

### Lightweight rule / skill / command manifests (3)
| Plugin | Scope |
|---|---|
| `botling.orchestration` | Default orchestration rule manifest (`rules.json`). |
| `botling.report` | Free-form HTML `report` skill (guide, shell, chart/diagram kit) and `--build-report` command wiring. |
| `botling.design` | Lightweight `/design` slash command manifest. |

## Tier 2 — Maintenance-Frozen (10 built-in plugins + distributed surfaces)

Keep building cleanly and passing existing tests. **Severe regression and security bugfixes only — no new features, no cross-app UI micro-tuning, and no new core/shell hooks added solely for Tier 2.**

### Frozen built-in plugins (10)
| Plugin | Scope |
|---|---|
| `botling.pin-area` | Pin 區 task card strip above chat. |
| `botling.git` | App-managed git worktrees panel, review view, and Worktrees settings page. |
| `botling.terminal` | Bottom-panel `node-pty` / xterm.js terminal. |
| `botling.whiteboard` | Main bot multi-bot whiteboard tab and `<whiteboard>` preview cards. |
| `botling.component-studio` | `<suggest-component>` studio workflow with Maintainer. |
| `botling.dev` | Botling self-development tools (`<install-build>`, `<app-screenshot/>`). |
| `botling.usage` | Quota rings in quick settings and Settings → Usage page. |
| `botling.chat-extras` | Image gallery, long-message fold, and long-paste chip. |
| `botling.deps` | Read-only Plugin dependencies & App features board. |
| `ccb-latex` | KaTeX math typesetting and composer formula preview. |

### Frozen distributed / cross-machine surfaces
| Surface | Code areas |
|---|---|
| Peer file fetch | `desktop/src/protocol/fetch.ts`, `desktop/src/server/fetch/`, `app_fetch` |
| Mobile relay & phone bridge extensions | `relay/`, `desktop/src/mobile-bridge/`, `desktop/src/remote/relay/` |

## Governance Rules

1. **Tier 1 changes:** Normal feature work, UX iteration, and refactoring follow `docs/code-standards.md`, `docs/ui-design-rules.md`, and `docs/engine-contract.md`.
2. **Tier 2 changes:**
   - **Allowed:** Fixes for build breakage, crashes, data loss, security/permission regressions, or API breaks caused by core/Tier 1 updates.
   - **Not allowed:** New user-facing features, new settings/knobs, speculative refactors, or cross-app CSS/layout micro-tuning.
   - **Build & test health:** Tier 2 plugins stay in `build:plugins` and existing tests must stay green; do not let Tier 2 rot into a broken build.
3. **Re-tiering:** Moving a plugin or surface between Tier 1 and Tier 2 requires explicit owner confirmation.
