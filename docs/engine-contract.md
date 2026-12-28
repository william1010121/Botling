# Botling 3 Engine Contract

Botling connects three coding-agent engines — **Claude** (`ClaudeHead` / `ClaudeWorkers`), **Codex** (`CodexHead` / `CodexSession`), and **Antigravity / Gemini** (`AgyAcpHead` / `AgyWorkers`). Instead of duplicating product behavior per engine or maintaining cross-engine emulation layers, Botling defines **one small Core Contract** required from every engine and a flat set of **Optional `capabilities` Flags** for engine-native extras.

## 1. Core Contract (required from every engine)

Every engine adapter must provide these six primitives over its simplest native transport. Each item below ends with a tag naming how it is checked (`doc-claims` lint rule, `docs/code-standards.md` S6): `[check: …]` a lint rule or test, `[review]` only a reviewer can check it, `[aspiration]` no check yet.

<!-- rules -->
1. **Lifecycle (`start` / `resume` / `stop` / `interrupt`)** [review]
   - `start`: spawn or attach a fresh session in the bot's working directory and report the persisted conversation/thread id.
   - `resume`: continue an existing conversation/thread id cleanly without replaying completed actions.
   - `stop`: terminate the session and clean up its child process group (`desktop/src/core/process/tree.ts`).
   - `interrupt`: abort an active turn without tearing down persisted session state.
2. **Unified Stream Events** [review]
   - Translate native wire output into Botling's normalized stream items (`desktop/src/core/agent/stream.ts` & `desktop/src/core/worker-core/events.ts`):
     - `textDelta`: incremental assistant output (and final assistant text).
     - `toolCall`: tool invocation start and completion/result.
     - `turnDone`: terminal turn outcome (`completed`, `interrupted`, `error`) with final reply text.
     - `error`: fatal or recoverable transport/runtime error.
     - `usage`: token and cost accounting when reported by the engine.
3. **Botling MCP Attachment** [review]
   - Attach Botling's own MCP server carrying all product tools (`desktop/src/core/app-tools/registry.ts`): orchestration (`app_handoff`, `app_send_message`, `app_cancel_task`, `app_task_checkpoint`, `app_notify_owner`; an `app_handoff` with `group: "report-writer"` is the research tickets' report writer, run on the Report writer setting (settings.json `reportWriter`, any engine; unset: `DEFAULT_REPORT_WRITER`, Antigravity on Gemini 4 Neon Low), on a model or effort of that engine the coordinator names for one handoff when `WorkerCore` knows it (advertised, an effort-suffix sibling of the setting's model, a Claude name, or Codex's resolver; otherwise the setting's), and continued by `WorkerCore` when the bot's last writer was at work within the hour on the same engine, model and effort), memory, Note (`app_note_*`), routines (`app_routines`), chat HTML attachments (`html_preview` and `html_render`, available to coordinators on active reply turns, where `html_render` can take the `preview` code of this turn's `html_preview` in place of the document, and both take `data` (local files the page reads by name while it is shown, never put into the document: a card reads the original each time it opens, or the copy that `copy: true` keeps beside the attachment; credential and key names are refused at attach and at every open); app-managed workers on every engine get `html_preview` alone, in a form that names no `html_render`, and may also preview their project's research-ticket cards under `.bot/tickets`), and plugin-contributed tools. Codex coordinators can use `app_read` to read UTF-8 text or list directories within the bot’s workspace. Codex advertises it only at `thread/start`. The workspace boundary is best-effort and does not resist a concurrent writer inside the bot’s folder. Codex and Antigravity heads have `app_archive_search` (`app-tools/archive-search.ts`), since neither has a Grep of its own: a plain grep (literal or regex, case-insensitive) of its own chat archive (`ctx.paths.archive`; no path parameter) that returns matching lines as `YYYY-MM.md:LINE: text`, capped in lines and line length, leaving out the message being answered. A Claude head is not given it and Greps its archive folder itself (user decision 2026-12-18); workers read the archive files directly. Because `.bot/` carries a `*` .gitignore and Claude's Grep is ripgrep (it skips ignored files when it walks a folder), every non-harmless Claude session has a PreToolUse hook (`BOT_FILES_GREP_HOOK`, `agent/bot-files-grep.ts`) that gives a Grep of a folder inside `.bot/` (not `.bot` itself, not worktrees) with no glob or type `glob: "*"`. The wake note points each head to its way.
   - Product features live in Botling MCP once so engines never re-implement orchestration, Note, or plugin logic. *(Codex currently carries the same tool set via `thread/start` `dynamicTools` and should migrate toward standard MCP attachment opportunistically.)*
4. **Unified Approval Callback (`allow / deny`)** [review]
   - Surface tool/command approval requests to Botling and accept a binary `allow` or `deny` decision (with optional deny reason/message).
   - Must fail closed on timeout, disconnect, malformed input, or unknown request id (`L-009`).
5. **Role Isolation (`coordinator` vs `worker`)** [review]
   - Enforce distinct tool inventories and instructions for coordinators vs workers using each engine's simplest native mechanism. A coordinator is told in its prompt to hand real work to workers and stay free to talk; its own file and shell tools are not held to its `.bot/` (the 2026-12-17 coordinator hard blocks were reverted on 2026-12-19, user decision: prompt reminder only).
     - **Claude**: `--strict-mcp-config`, `--disallowedTools`, and `engine-layer.ts` (`ENGINE_OFF_TOOLS` / `APP_WORKERS_OFF_TOOLS`).
     - **Codex**: per-role `dynamicTools` (or MCP server scope) + `features.multi_agent = false`.
     - **Antigravity**: per-role `AgyMcpBridge` tool list + ACP policy hooks.
     - **`app_wait` is a worker's tool only** (never a coordinator's; not a plugin-started or satellite worker's, nor one whose definition's `tools` leave out `Bash`): it hands a long job's check to the app, which resumes that worker within its cache window and otherwise wakes its owner to start a fresh one (`worker-core/wait.ts`). The app runs the check outside the engine's sandbox, so the user approves the command as for the worker's own shell calls (Claude's and Antigravity's permission card; for Codex's dynamic tool the app's own card), except where that engine's approvals are bypassed. `app_progress` goes with it, to the same workers and by the same approval: a progress command the app runs about once a minute while that run lasts, shown in the waiting pane (`worker-core/progress-check.ts`).
   - **A tidy waits only for its own worker** (`workersRunIn: "head"`): the idle sleep, a quit and an engine switch wait for the worker their memory turn started and hide only that worker's report; any other worker's report is shown or stays pending, and holds up no quit (`bot/head.ts` `tidyWorkers`).
6. **Botling Skills Directory Mounting** [review]
   - Mount enabled Botling plugin skills (`skills/<name>/SKILL.md`) through the engine's native skill discovery path (Claude `--plugin-dir`, Antigravity materialized `<GEMINI_HOME>/config/skills/<skill>`, Codex skills directory).
   - Every engine's skill layout and symlink/path-containment rule must be verified against the real binary (`L-032`).

<!-- /rules -->

## 2. Optional `capabilities` Flags

Capabilities beyond the Core Contract are declared explicitly per engine, in one table: `ENGINE_CAPABILITIES` in `desktop/src/core/agent/capabilities.ts` (`Record<Engine, EngineCapabilities>`; each value cites the file it was read from). The flags below are fields of that table, plus the ones code really branches on (`workerAdapterSteers`, `asksForPlugins`, `toolTransport`, `appWorkers`). `test/unit/engine-capabilities.test.ts` holds the readers that still spell a difference themselves (`WorkerAdapter.steersRunning`, `EFFORTS_BY_ENGINE`, `DELEGATION_CAPS`) to the table. UI controls and prompt sections adapt or hide gracefully whenever a flag is `false`. **Never build complex emulation layers or expand cross-engine prompt matrices to paper over a missing engine capability.**

| Capability flag | Meaning | Current support (Claude / Codex / Antigravity) | Graceful behavior when `false` |
|---|---|---|---|
| `inTurnSteer` | Inject user/coordinator words directly into an in-progress turn (`steer` / `turn/steer`). | Claude: yes · Codex: yes · Antigravity: no | Queue the message for the next turn (or report busy for running workers); omit mid-turn steer wording from prompts. |
| `effortLevels` | Per-session / per-worker reasoning-effort levels the engine's own control takes (the table field re-uses `EFFORTS_BY_ENGINE` in `contract/efforts.ts`; an empty list means no picker). A model narrows it through model discovery's `DiscoveredModel.efforts` (Claude `supportedEffortLevels`, Codex `supportedReasoningEfforts`, Antigravity ACP 1.5: each model's `thought_level` options; `null` = not reported, `[]` = the model takes none). | Claude: low–max · Codex: low–xhigh · Antigravity: low–xhigh (ACP `thinking_level`); ACP Orchestrator models: none | Hide effort picker in UI and omit `effort` parameter from `app_handoff` schema/prompts (no engine is empty today). A model whose `efforts` is `[]` keeps its effort control, disabled, with a tooltip saying the engine ignores it; in the composer's shared effort such a head does not narrow the other heads' levels. [check: agy-15.test.ts, settings-dropdowns.test.ts] |
| `externalMcpOptIn` | Per-bot opt-in mounting of user external MCP servers (`external-mcp.ts`). | Claude: yes · Codex: no · Antigravity: no | Hide external MCP toggle for bots on that engine; mount only Botling MCP + enabled plugin MCPs. |
| `quotaProbe` | Read-only provider subscription quota / rate-limit probe (`quota.ts`, `agy-quota-api.ts`). | Claude: yes · Codex: yes · Antigravity: yes (separate API) | Omit or show unavailable state for that engine's quota ring without failing startup. |
| `toolResultImages` | Send a native image block with tool measurements and diagnostics. | Claude: yes (SDK MCP image) · Codex: yes (dynamic tool inputImage) · Antigravity: offloads the MCP image to a file | Return height and diagnostics with the image block. Antigravity opens the offloaded PNG with native `read_file`. |
| `toolInventoryKeepsSession` | Keep the native conversation when the tab’s tool inventory changes. | Claude: yes · Codex: no · Antigravity: no (conservative until a live ACP check) | Create a new provider conversation and keep the old chat history. |
| `isolatedGit` | Single-request automatic approval for isolated `bot/` worktree commits (`isolated-git.ts`). | Claude: no · Codex: yes · Antigravity: no | Fall back to normal manual approval for git commands; omit isolated-git grant wording. |

**Model lists** (`engine.models`, `app_list_models`; `modelDiscoveryService`, `agent/model-discovery.ts`): the core
keeps the last `ready` list per engine and bot folder (Antigravity: one for all), in `<dataDir>/model-lists.json` over restarts.
A kept list answers at once; after 10 minutes the engine is also asked behind it, and the next reader gets that list.
A failure never replaces a list; a `signed-out` answer, or another or updated engine program, drops it;
`refresh: true` (the Refresh buttons) asks the engine. [check: model-discovery.test.ts]

Codex keeps the dynamic tools set at `thread/start`. A coordinator can resume a thread with a compatible standard
or pre-`app_read` stamp. Resuming preserves the existing inventory and stamp. A thread stamped with any other
inventory (for example the project Workflow tools, removed on 2026-12-16, one from before `app_archive_search`, added on 2026-12-18, one from before `html_render` took `preview`, 2026-12-22, or one from before the two tools took `data`, 2026-12-24) is not resumed: a new coordinator thread
starts and the old thread id stays in `.previous-threads`. [check: codex.test.ts]

## 3. Adoption Rules

<!-- rules -->
- **MCP-first by default:** Every new Botling product feature (tools, workspace actions, plugin integrations) is exposed through Botling MCP (or core/plugin APIs) once — never implemented separately per engine. [review]
- **No engine hacks in core:** `desktop/src/core/bot/` and `desktop/src/core/server/` must talk to engines through the Core Contract and `capabilities` flags, not `if (engine === ...)` workarounds. [check: engine-name-ratchet]
- **Capabilities table is the only place engines differ:** a new engine difference is a new field in `ENGINE_CAPABILITIES` (`desktop/src/core/agent/capabilities.ts`), never a name comparison (`engine === "…"`, `instanceof <X>Head`) in `core/bot` / `core/server`. Readers that still compare names are migrated to the table when their file is next touched. [check: engine-name-ratchet, engine-capabilities.test.ts]
- **Capability-gated prompts (`L-023`):** Prompt lines that mention an optional capability are included only when that engine declares the corresponding flag `true`. [review]
- **Opportunistic convergence:** Do not schedule a big-bang rewrite of existing adapters (`desktop/src/core/agent/*`, `desktop/src/core/worker-core/adapter.ts`). Whenever an adapter is touched for a bugfix or feature, trim legacy divergence and move it closer to this contract. [aspiration]
<!-- /rules -->

Apps outside Botling are not engines. The Gemini app connection (`desktop/src/core/outside-mcp/`, `docs/gemini-html-mcp.md`)
serves the same `renderDocument` / `captureHtmlPreview` the chat's `html_preview` and `html_render` use, over its own
loopback transport with its own tool descriptions (no chat turn, no `<render>` attachment). It adds no `capabilities` flag
and no engine branch in core.
