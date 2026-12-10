# Botling plugin SDK

Built-in plugins can import from `@botling/plugin-sdk`. The entry point re-exports four groups.

| Group | Surface |
| --- | --- |
| Host | The `BotlingApi` object passed to a program part, its data types, and the typed method table. |
| Frame | Existing frame message and status types. P14b owns the typed frame-side `ccb` API. |
| UI | Data types and helpers for cards, Markdown, routines, and chat UI. |
| Kernel | Web activation and page capability types, plus kernel registration and disposal types. |

P14d–i migrate the callers. P14k enforces the import boundary and records any dated exceptions with their owning card. The module is internal to this repository. The host, frame, and kernel groups are type-only.

P14d must add a `@botling/plugin-sdk` alias to `desktop/vitest.config.mts` when the first plugin imports it.

## Permissions

Declare `files` for `api.bots.folder`, `exec` for `api.approvals.check/state/run`, and `cards` for `api.cards` and `api.chat.setData`. Running a command through approvals still requires the user's approval for that command.

In a plugin frame, `ccb.tile` and `ccb.card` return a URL for a sandboxed child iframe. Pass `answer: true` to opt in to `ccb.answer` with `bots`, or `save: true` to opt in to `ccb.save` with `files`. Omit either flag for a read-only action. The component posts its existing `answer` or `save` message to the plugin frame. Handle it by matching the child iframe's `contentWindow` to the event's source. The frame controls where an answer goes and where saved data is kept.

## To replace

The inventory covers all 18 built-in folders, including tests. Fifteen folders import app internals. This list contains 94 distinct source/name pairs and 173 file/name uses. File paths are relative to `desktop/builtin-plugins/`.

Use the API object passed to the plugin for live app state, rendering hooks, host operations, and permissions. Keep test harnesses on their app-side fixtures until the migration defines a replacement. The stylesheet rows name the imported asset and the entry point row identifies the test's module initialization.

### `desktop/src/contract`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/desk-output.ts` | `DisplayView`, `SpecChipView` |

### `desktop/src/core/agent/runner`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/util.test.ts` | `childEnvironment` |

### `desktop/src/core/bot`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/studio.ts` | `GuestAnswer` |

### `desktop/src/core/briefing`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/util.test.ts` | `characterCount`, `characterPrefix` |
| `botling.component-studio/src/desk-output.ts` | `Clock` |
| `botling.component-studio/src/specs.ts` | `Clock`, `characterCount`, `characterPrefix` |

### `desktop/src/core/components/library`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/desk.ts` | `safeName` |
| `botling.component-studio/src/specs.ts` | `BUILT_INS`, `safeName` |

### `desktop/src/core/components/refresh`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/specs.ts` | `DEFAULT_MINUTES`, `PinRefresh`, `clampMinutes` |

### `desktop/src/core/durable/atomic`

| Plugin file | Imported names |
| --- | --- |
| `botling.dev/src/swap.ts` | `writeFileAtomic` |
| `botling.git/src/review.ts` | `writeFileAtomic` |
| `botling.git/src/worktrees.ts` | `writeFileAtomic` |

### `desktop/src/core/note-cells`

| Plugin file | Imported names |
| --- | --- |
| `botling.note/src/branch.js` | `DEFAULT_FORK`, `END_LINE`, `IMPLICIT_ROUTE`, `branchLine`, `cleanName`, `isBranchMarker`, `isCellLine`, `parseBranches`, `routeLine` |
| `botling.note/src/cardsrc.js` | `cardAt`, `cardRefreshSeconds`, `showAttributes` |
| `botling.note/src/cells.js` | `CELL_LINE`, `cellRuns`, `cellType`, `isCellLine` |
| `botling.note/src/table.js` | `isDelimLine`, `isRowLine`, `splitRow`, `tableAt` |
| `botling.note/src/ui-text.js` | `classifyLines` |
| `botling.note/test/branch.test.ts` | `classifyLines` |

### `desktop/src/core/page-preview`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/specs.ts` | `filePath`, `isArtifactPage`, `pageInCard` |

### `desktop/src/core/plugins/studio-seam`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/studio.ts` | `StudioChat`, `StudioCommandState`, `StudioLibrary`, `StudioLibraryEntry`, `StudioLine` |

### `desktop/src/core/preview-url`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/specs.ts` | `PAGE_COMPONENT` |

### `desktop/src/core/process/kill-tree`

| Plugin file | Imported names |
| --- | --- |
| `botling.terminal/src/terminals.ts` | `killTree`, `processStartTime`, `signalGroup` |

### `desktop/src/core/prompt-arch`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/src/catchup.ts` | `composeSummarizer` |

### `desktop/src/core/prompts`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/util.test.ts` | `LANGUAGE_PROMPT_NAMES` |

### `desktop/src/core/reply`

| Plugin file | Imported names |
| --- | --- |
| `botling.component-studio/src/specs.ts` | `Display`, `parseReply` |

### `desktop/src/core/self-update`

| Plugin file | Imported names |
| --- | --- |
| `botling.dev/src/swap.ts` | `DEV_WORK_DIR`, `devWorkRoot`, `externalVolume`, `folderAvailable` |

### `desktop/src/core/shell`

| Plugin file | Imported names |
| --- | --- |
| `botling.terminal/src/shells.ts` | `ShellDeps`, `systemShellDeps` |
| `botling.terminal/test/shells.test.ts` | `ShellDeps` |

### `desktop/src/core/store/records`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/util.test.ts` | `fromSwiftDate`, `toSwiftDate` |
| `botling.component-studio/src/desk-output.ts` | `ChatRecord`, `toSwiftDate` |
| `botling.component-studio/src/desk.ts` | `ChatRecord`, `toSwiftDate` |
| `botling.component-studio/src/specs.ts` | `ChatRecord`, `newId` |
| `botling.component-studio/test/fake-studio.ts` | `toSwiftDate` |
| `botling.whiteboard/test/board.test.ts` | `ChatRecord`, `isOpenQuestion` |

### `desktop/src/katex-fonts`

| Plugin file | Imported names |
| --- | --- |
| `botling.note/src/katex-style.ts` | `katexFonts` |

### `Web/src/board-summary`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/board-summary.test.ts` | `resetBoardAsks` |

### `Web/src/bridge`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/support.ts` | `sent` |
| `botling.catchup/test/board-summary.test.ts` | `sent` |
| `botling.catchup/test/decision-sync-viewer.test.ts` | `sent` |
| `botling.catchup/test/group.test.ts` | `sent` |
| `botling.catchup/test/no-jump.test.ts` | `sent` |
| `botling.catchup/test/viewer.test.ts` | `sent` |
| `botling.chat-extras/test/paste.test.ts` | `sent` |
| `botling.component-studio/test/web.test.ts` | `sent` |
| `botling.pin-area/test/standing-chip.test.ts` | `sent` |
| `botling.pin-area/test/web.test.ts` | `sent` |

### `Web/src/components`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/live.test.ts` | `componentElement`, `componentPage`, `keepFrames`, `refreshDueCards` |
| `botling.board/test/pins.test.ts` | `chatSize`, `componentElement` |
| `botling.board/test/state.test.ts` | `componentPage`, `keepFrames` |
| `botling.board/test/visible.test.ts` | `refreshDueCards` |
| `botling.catchup/test/decision-sync-viewer.test.ts` | `componentPage` |

### `Web/src/composer`

| Plugin file | Imported names |
| --- | --- |
| `botling.chat-extras/test/chat-page.ts` | `Composer` |
| `botling.chat-extras/test/paste.test.ts` | `Composer` |
| `botling.component-studio/test/web.test.ts` | `Composer` |
| `botling.pin-area/test/mention-source.test.ts` | `Composer` |
| `botling.pin-area/test/standing-chip.test.ts` | `Composer` |
| `botling.pin-area/test/web.test.ts` | `Composer` |

### `Web/src/composer-host`

| Plugin file | Imported names |
| --- | --- |
| `botling.pin-area/test/mention-source.test.ts` | `setComposerHost` |

### `Web/src/contract`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/src/kit.ts` | `shared` |
| `botling.board/test/words.test.ts` | `shared` |

### `Web/src/i18n`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/words.test.ts` | `setLanguage` |
| `botling.catchup/test/decision-sync-viewer.test.ts` | `setLanguage` |
| `botling.catchup/test/full-components.test.ts` | `setLanguage` |
| `botling.catchup/test/shelf-view.test.ts` | `setLanguage` |
| `botling.catchup/test/viewer.test.ts` | `setLanguage` |
| `botling.pin-area/test/web.test.ts` | `setLanguage` |

### `Web/src/lightbox`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/viewer.test.ts` | `closeLightbox`, `openLightbox` |
| `botling.chat-extras/test/gallery.test.ts` | `closeLightbox`, `handleMediaClicks` |

### `Web/src/main`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/page.ts` | `(module initialization)` |

### `Web/src/markdown`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/test/decision-sync-viewer.test.ts` | `mediaHTML`, `renderMarkdown` |
| `botling.catchup/test/full-components.test.ts` | `mediaHTML`, `renderMarkdown` |
| `botling.catchup/test/viewer.test.ts` | `mediaHTML`, `renderMarkdown` |
| `botling.chat-extras/test/gallery.test.ts` | `renderMarkdown`, `setMediaSource` |

### `Web/src/messages`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/activation.test.ts` | `messageElement` |
| `botling.board/test/live.test.ts` | `messageElement` |
| `botling.board/test/pins.test.ts` | `feedback`, `messageElement`, `messageMenu` |
| `botling.board/test/state.test.ts` | `messageElement` |
| `botling.board/test/support.ts` | `extensions` |
| `botling.board/test/visible.test.ts` | `messageElement` |
| `botling.catchup/test/decision-sync-viewer.test.ts` | `messageElement` |
| `botling.chat-extras/test/fold.test.ts` | `messageElement` |
| `botling.chat-extras/test/gallery.test.ts` | `messageElement` |
| `botling.chat-extras/test/paste.test.ts` | `messageElement` |
| `botling.component-studio/test/web.test.ts` | `extensions`, `messageElement` |
| `botling.pin-area/test/web.test.ts` | `messageElement` |

### `Web/src/plugins`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/activation.test.ts` | `PluginHost`, `PluginSpec` |
| `botling.board/test/pins.test.ts` | `studioSeam` |
| `botling.board/test/support.ts` | `pageKit`, `studioSeam` |
| `botling.catchup/test/page.ts` | `PluginHost`, `PluginSpec` |
| `botling.chat-extras/test/chat-page.ts` | `PluginHost`, `PluginSpec` |
| `botling.chat-extras/test/paste.test.ts` | `PluginHost` |
| `botling.component-studio/test/web.test.ts` | `PluginHost`, `PluginSpec`, `studioSeam` |
| `botling.pin-area/test/mention-source.test.ts` | `PluginHost`, `PluginSpec` |
| `botling.pin-area/test/web.test.ts` | `PluginHost`, `PluginSpec` |

### `Web/src/refresh`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/pins.test.ts` | `parseInterval`, `refreshWords` |

### `Web/src/source-snapshot`

| Plugin file | Imported names |
| --- | --- |
| `botling.catchup/src/viewer.ts` | `requestSourceSnapshot`, `staticSourcePage` |
| `botling.catchup/test/decision-sync-viewer.test.ts` | `staticSourcePage` |
| `botling.catchup/test/full-components.test.ts` | `requestSourceSnapshot`, `sourceSnapshotScript`, `staticSourcePage` |

### `Web/src/tokens.css`

| Plugin file | Imported names |
| --- | --- |
| `botling.deps/src/web.ts` | `default` |
| `botling.git/src/web.ts` | `default` |
| `botling.routines/src/web.ts` | `default` |
| `botling.terminal/src/web.ts` | `default` |
| `botling.usage/src/web.ts` | `default` |
| `botling.whiteboard/src/web.ts` | `default` |

### `Web/src/visible`

| Plugin file | Imported names |
| --- | --- |
| `botling.board/test/activation.test.ts` | `setWindowVisible` |
| `botling.board/test/visible.test.ts` | `setWindowVisible` |
