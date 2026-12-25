// The app page's side of the chat frame's focus recovery (moved out of ChatFrame.tsx).
import { useEffect, type RefObject } from "react";
import { inputTrace } from "../input-trace";
import type { nativeEditor } from "../editor-surface";
import { CHAT_ORIGIN, CHAT_TARGET, type ShellMessage } from "./protocol";

export function useShellFocusRecovery(frame: RefObject<HTMLIFrameElement | null>, editor: () => ReturnType<typeof nativeEditor> | undefined, passive: boolean): void {
  // The frame owns loss detection and text input. The shell only restores its window before
  // typing, never serializes a key, and keeps explicit shell targets authoritative.
  useEffect(() => {
    if (editor() || passive) return;
    let recoveryUntil = Date.now() + 3_000;
    let composerIntended = true;
    let shellTargetChosen = false;
    let lastShellIntentAt = 0;
    let frameStartedAt = 0;
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    let traceTimerPending = false;
    const element = frame.current;
    const mark = (event: string, extra: Record<string, unknown> = {}) => inputTrace()?.mark(event, () => ({
      recoveryUntil, composerIntended, shellTargetChosen, lastShellIntentAt, frameStartedAt,
      now: Date.now(), ...inputTrace()!.snapshot(), ...extra,
    }));
    const recoverFocus = () => {
      mark("shell.recover.check");
      if (!composerIntended || shellTargetChosen || Date.now() >= recoveryUntil || !document.hasFocus()) {
        mark("shell.recover.blocked"); return;
      }
      const active = document.activeElement;
      if (active !== document.body && active !== document.documentElement && active !== element) {
        mark("shell.recover.explicitTarget"); return;
      }
      mark("shell.recover.focus.before");
      element?.contentWindow?.focus();
      mark("shell.recover.focus.after");
      const traceId = mark("shell.recover.send");
      const message: ShellMessage = { botling: "recoverFocus", ...(traceId ? { traceId } : {}) };
      element?.contentWindow?.postMessage(message, CHAT_TARGET);
    };
    const focusChanged = () => {
      if (traceTimerPending) mark("shell.recover.timer.cancel");
      clearTimeout(focusTimer);
      const cause = mark("shell.recover.timer.schedule");
      traceTimerPending = true;
      focusTimer = setTimeout(() => { traceTimerPending = false; mark("shell.recover.timer.fire", { cause }); recoverFocus(); }, 0);
    };
    const loaded = () => {
      mark("shell.frame.load");
      // New document time precedes its scripts/load. An old shell click must not disable the new
      // frame; a new click/Tab while it loads must still win, even if its intent arrives later.
      shellTargetChosen = lastShellIntentAt >= frameStartedAt;
      focusChanged();
    };
    const intent = (event: MessageEvent) => {
      if (event.source !== element?.contentWindow || event.origin !== CHAT_ORIGIN || event.data?.botling !== "composerIntent") return;
      mark("shell.composerIntent.receive", { traceId: event.data.traceId, value: event.data.value,
        receivedStartedAt: event.data.startedAt, receivedRecoveryUntil: event.data.recoveryUntil });
      if (typeof event.data.startedAt !== "number" || event.data.startedAt < frameStartedAt) {
        mark("shell.composerIntent.stale"); return;
      }
      if (event.data.startedAt > frameStartedAt) {
        frameStartedAt = event.data.startedAt;
        shellTargetChosen = lastShellIntentAt >= frameStartedAt;
      }
      composerIntended = event.data.value === true;
      recoveryUntil = typeof event.data.recoveryUntil === "number" ? event.data.recoveryUntil : 0;
      mark("shell.composerIntent.applied");
      if (recoveryUntil) focusChanged();
    };
    const chooseShell = () => {
      shellTargetChosen = true; lastShellIntentAt = performance.timeOrigin + performance.now();
      mark("shell.intent.explicit");
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Tab" || event.key === "Escape") chooseShell(); };
    element?.addEventListener("load", loaded);
    window.addEventListener("message", intent);
    window.addEventListener("pointerdown", chooseShell, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("focus", focusChanged);
    window.addEventListener("focusin", focusChanged);
    return () => {
      if (traceTimerPending) mark("shell.recover.timer.cancel", { cleanup: true });
      clearTimeout(focusTimer);
      element?.removeEventListener("load", loaded);
      window.removeEventListener("message", intent);
      window.removeEventListener("pointerdown", chooseShell, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("focus", focusChanged);
      window.removeEventListener("focusin", focusChanged);
    };
  }, [editor, passive]);
}
