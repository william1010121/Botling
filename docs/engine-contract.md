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
   - Attach Botling's own MCP server carrying all product tools (`desktop/src/core/app-tools/registry.ts`): orchestration (`app_handoff`, `app_send_message`, `app_cancel_task`, `app_task_checkpoint`, `app_notify_owner`; an `app_handoff` with `group: "report-writer"` is the research tickets' report writer, run on the Report writer setting (settings.json `reportWriter`, any engine; unset: `DEFAULT_REPORT_WRITER`, Antigravity on Gemini 4 Neon Low), on a model or effort of that engine the coordinator names for one handoff when `WorkerCore` knows it (advertised, an effort-suffix sibling of the setting's model, a Claude name, or Codex's resolver; otherwise the setting's), and continued by `WorkerCore` when the bot's last writer was at work within the hour on the same engine, model and effort), memory, Note (`app_note_*`), in-app Browser (`app_browser_*`), routines (`app_routines`), chat HTML attachments (`html_preview` and `html_render`, available to coordinators on active reply turns; app-managed workers on every engine get `html_preview` alone, in a form that names no `html_render`, and may also preview their project's research-ticket cards under `.bot/tickets`), and plugin-contributed tools. Codex coordinators can use `app_read` to read UTF-8 text or list directories among the bot’s own files (`<project>/.bot/` without its `worktrees/`; the main bot’s and Maintainer’s whole folder). Codex advertises it only at `thread/start`. The boundary is best-effort and does not resist a concurrent writer inside the bot’s folder. Every head (Claude, Codex, Antigravity) has `app_archive_search` (`app-tools/archive-search.ts`): a plain-text search, or the last N messages, of its own chat archive (`ctx.paths.archive`; no path parameter), whole messages capped at about 24 KB, leaving out the message being answered; workers read the archive files directly. The wake note and the 150k fresh-session note point to it.
   - Product features live in Botling MCP once so engines never re-implement orchestration, Note, Browser, or plugin logic. *(Codex currently carries the same tool set via `thread/start` `dynamicTools` and should migrate toward standard MCP attachment opportunistically.)*
4. **Unified Approval Callback (`allow / deny`)** [review]
   - Surface tool/command approval requests to Botling and accept a binary `allow` or `deny` decision (with optional deny reason/message).
   - Must fail closed on timeout, disconnect, malformed input, or unknown request id (`L-009`).
5. **Role Isolation (`coordinator` vs `worker`)** [review]
   - Enforce distinct tool inventories and instructions for coordinators vs workers using each engine's simplest native mechanism. A coordinator only dispatches (user decision 2026-12-17): no shell, and its file tools reach only its own files (`desktop/src/core/agent/coordinator-scope.ts`; not Maintainer, not a bot whose delegation is "onRequest"); workers keep every tool.
     - **Claude**: `--strict-mcp-config`, `--disallowedTools`, and `engine-layer.ts` (`ENGINE_OFF_TOOLS` / `APP_WORKERS_OFF_TOOLS`); a coordinator also loses Bash, Monitor, Glob and LSP, and a PreToolUse hook (`COORDINATOR_SCOPE_HOOK`) holds Read, Grep, Write and Edit to its own files (not `.bot/worktrees/`; Read also opens the real folders of its loaded skills). A project bot with the research-tickets skill keeps Bash for one command, matched word for word: `node <botling.tickets bin/ticket.mjs> --project <its folder> …` (user decision 2026-12-17). Files attached from outside its own files are not opened; the prompt hands them to a worker.
     - **Codex**: per-role `dynamicTools` (or MCP server scope) + `features.multi_agent = false`. A coordinator has had no shell since its first head (`features.shell_tool: false`), so it runs no ticket CLI either.
     - **Antigravity**: per-role `AgyMcpBridge` tool list + ACP policy hooks. A coordinator keeps native `read_file` (it opens its cards' preview images, which agy offloads under `<GEMINI_HOME>/antigravity-acp/brain/`), but a `^read_file$` PreToolUse hook answers `force_ask` on every call, and the protocol's permission answer (`agyReadAllowed`) allows only its own files, those previews and its skills; anything else is refused, and since agy ends a turn on a refused permission without a word, `AgyAcpHead` sends the turn again (at most `AGY_READ_RESENDS`) saying to hand the file to a worker (user decision 2026-12-17).
6. **Botling Skills Directory Mounting** [review]
   - Mount enabled Botling plugin skills (`skills/<name>/SKILL.md`) through the engine's native skill discovery path (Claude `--plugin-dir`, Antigravity materialized `<GEMINI_HOME>/config/skills/<skill>`, Codex skills directory).
   - Every engine's skill layout and symlink/path-containment rule must be verified against the real binary (`L-032`).

<!-- /rules -->

## 2. Optional `capabilities` Flags

Capabilities beyond the Core Contract are declared explicitly per engine, in one table: `ENGINE_CAPABILITIES` in `desktop/src/core/agent/capabilities.ts` (`Record<Engine, EngineCapabilities>`; each value cites the file it was read from). The flags below are fields of that table, plus the ones code really branches on (`workerAdapterSteers`, `drawsComponents`, `toolTransport`, `appWorkers`). `test/unit/engine-capabilities.test.ts` holds the readers that still spell a difference themselves (`WorkerAdapter.steersRunning`, `EFFORTS_BY_ENGINE`, `DELEGATION_CAPS`) to the table. UI controls and prompt sections adapt or hide gracefully whenever a flag is `false`. **Never build complex emulation layers or expand cross-engine prompt matrices to paper over a missing engine capability.**

| Capability flag | Meaning | Current support (Claude / Codex / Antigravity) | Graceful behavior when `false` |
|---|---|---|---|
| `inTurnSteer` | Inject user/coordinator words directly into an in-progress turn (`steer` / `turn/steer`). | Claude: yes · Codex: yes · Antigravity: no | Queue the message for the next turn (or report busy for running workers); omit mid-turn steer wording from prompts. |
| `effortLevels` | Per-session / per-worker reasoning-effort levels the engine's own control takes (the table field re-uses `EFFORTS_BY_ENGINE` in `contract/efforts.ts`; an empty list means no picker). A model narrows it through model discovery's `DiscoveredModel.efforts` (Claude `supportedEffortLevels`, Codex `supportedReasoningEfforts`, Antigravity ACP 1.5: each model's `thought_level` options; `null` = not reported, `[]` = the model takes none). | Claude: low–max · Codex: low–xhigh · Antigravity: low–xhigh (ACP `thinking_level`); ACP Orchestrator models: none | Hide effort picker in UI and omit `effort` parameter from `app_handoff` schema/prompts (no engine is empty today). A model whose `efforts` is `[]` keeps its effort control, disabled, with a tooltip saying the engine ignores it; in the composer's shared effort such a head does not narrow the other heads' levels. [check: agy-15.test.ts, settings-dropdowns.test.ts] |
| `externalMcpOptIn` | Per-bot opt-in mounting of user external MCP servers (`external-mcp.ts`). | Claude: yes · Codex: no · Antigravity: no | Hide external MCP toggle for bots on that engine; mount only Botling MCP + enabled plugin MCPs. |
| `quotaProbe` | Read-only provider subscription quota / rate-limit probe (`quota.ts`, `agy-quota-api.ts`). | Claude: yes · Codex: yes · Antigravity: yes (separate API) | Omit or show unavailable state for that engine's quota ring without failing startup. |
| `toolResultImages` | Send a native image block with tool measurements and diagnostics. | Claude: yes (SDK MCP image) · Codex: yes (dynamic tool inputImage) · Antigravity: offloads the MCP image to a file | Return height and diagnostics with the image block. Antigravity opens the offloaded PNG with native `read_file`. |
| `toolInventoryKeepsSession` | Keep the native conversation when the tab’s tool inventory changes. | Claude: yes · Codex: no · Antigravity: no (conservative until a live ACP check) | Create a new provider conversation and keep the old chat history. |
| `coordinatorReadsScoped` | A coordinator's file reads are held to its own files (`coordinator-scope.ts`). | Claude: yes (hook) · Codex: yes (`app_read`) · Antigravity: yes (ACP 1.5: a `force_ask` hook on `read_file` and `agyReadAllowed` in the permission answer; previews and skills stay readable) | The engine still has no shell, search or write tool for the head; its prompt says to delegate reads. |
| `freshSessionAtContext` | The conversation size (tokens) at which a head starts a new session at its next turn, briefed from memory and recent chat like a cold cache (`BotHead.sessionFull`; not while its session's workers are at work). | All three: `HEAD_FRESH_SESSION_TOKENS` (150k). Measured as the last model call's prompt, never a running total: Claude the last main assistant line's `usage` (input + cache read + cache creation); Codex `thread/tokenUsage/updated` `last.totalTokens`; Antigravity ACP `usage_update.used` | The session runs on; the engine compacts on its own. |
| `isolatedGit` | Single-request automatic approval for isolated `bot/` worktree commits (`isolated-git.ts`). | Claude: no · Codex: yes · Antigravity: no | Fall back to normal manual approval for git commands; omit isolated-git grant wording. |

Codex keeps the dynamic tools set at `thread/start`. A coordinator can resume a thread with a compatible standard
or pre-`app_read` stamp. Resuming preserves the existing inventory and stamp. A thread stamped with any other
inventory (for example the project Workflow tools, removed on 2026-12-16, or one from before `app_archive_search`, added on 2026-12-18) is not resumed: a new coordinator thread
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
