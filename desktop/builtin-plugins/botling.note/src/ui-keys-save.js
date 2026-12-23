// botling.note, web part, mount part 6 (M7-S106): the keyboard (`keydown`), pasting and dropping images, the save timer
// (`changed` / `flush` / `conflict`), `load` and `localize`. Moved out of ui.js without a change; `install` runs where the
// code used to run in `mount`. What it borrows from the earlier parts it reads through `api` (the destructure below: parts 1
// to 5 registered all of it before this runs); what the rest of `mount` needs from here (`load`, `flush`) it finds on `api`
// after `install` returns (the last statement). The earlier parts call `keydown`, `flash`, `changed` and `flush` through their
// forwarders, which look them up on `api` when called.

import { importImage, localizeNote, IMAGE_API_AVAILABLE } from "./assets.js";
import { SAVE_MS } from "./ui-css.js";
import { draftSender } from "./draft.js";
import { openAnchor, setBots, classify, QUOTE_LEAD } from "./ui-text.js";

export function install(st, api) {
  const { ccb } = api;
  const {
    page, fileInput, warn, setStatus, showState, text, setText, model, checkCut, restorePos, viewNow, prevEditable,
    nextEditable, lastEditable, closePopup, movePopup, snap, record, cellKey, branchAt, goLine, activate, render,
    selectAllFrom, stepDown, stepUp, startSel, isQuoteKey,
  } = api;

  function keydown(e, ta, i) {
    const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0;
    const atEnd = ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length;
    if (e.isComposing) return;
    if (st.popup?.kind === "insert") {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        movePopup(e.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const s = st.popup.items[st.popup.idx];
        if (s && !s.it.disabled) s.it.run();
        else if (s) s.it.onDisabled?.();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        st.dismissed = true;
        st.plusMode = false;
        closePopup();
        return;
      }
    }
    const cellEl = ta.closest(".cell");
    if (cellEl && cellEl.dataset.type !== "branch" && cellKey(e, cellEl)) {
      e.preventDefault();
      return;
    }
    if (isQuoteKey(e) && classify(st.lines)[i].kind === "text") {
      e.preventDefault();
      const pos = ta.selectionStart ?? 0;
      const had = ta.value.match(QUOTE_LEAD)?.[0] ?? "";
      const before = snap();
      st.lines[i] = had ? ta.value.slice(had.length) : `> ${ta.value}`;
      changed();
      record(before);
      activate(i, Math.max(0, pos + (had ? -had.length : 2)));
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "b") {
      e.preventDefault();
      if (classify(st.lines)[i].kind === "text") branchAt(i);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      selectAllFrom(i); // the cell; again: the whole note
      return;
    }
    if (e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      // from the first / last row of the line on: whole lines
      const down = e.key === "ArrowDown";
      const one = ta.scrollHeight <= ta.clientHeight + 4;
      if (one || (down ? ta.selectionEnd === ta.value.length : ta.selectionStart === 0)) {
        const h = down ? stepDown(i) : stepUp(i);
        if (h >= 0) {
          e.preventDefault();
          startSel(i, h);
        }
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const at = ta.selectionStart;
      const before = ta.value.slice(0, at);
      let after = ta.value.slice(ta.selectionEnd);
      // keep a list going
      const li = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/.exec(before);
      let lead = "";
      if (li && !/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?$/.test(before) && !classifyIn(i)) {
        const marker = /\d/.test(li[2]) ? `${parseInt(li[2], 10) + 1}${li[2].slice(-1)}` : li[2];
        lead = `${li[1]}${marker} ${li[3] ? "[ ] " : ""}`;
      } else if (li && /^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?$/.test(before)) {
        st.lines[i] = ""; // Enter on an empty list item ends the list
        after = ta.value.slice(ta.selectionEnd);
        st.lines.splice(i + 1, 0, after);
        changed();
        activate(i + 1, 0);
        return;
      }
      st.lines[i] = before;
      st.lines.splice(i + 1, 0, lead + after);
      changed();
      activate(i + 1, lead.length);
    } else if (e.key === "Backspace" && atStart && i > 0) {
      e.preventDefault();
      const m = model();
      const run = m.cells.runs[m.cells.at[i]];
      if (!st.lines[i] && run && run.aboveCell && run.start === i && run.end === i) {
        // an empty cell of one line: Backspace removes the cell (and its `cell` line), like Jupyter's merge up
        st.lines.splice(i - 1, 2);
        changed();
        const p = prevEditable(i - 1);
        if (p >= 0) activate(p, st.lines[p].length);
        else { st.active = -1; render(); }
        return;
      }
      if (m.info[i - 1].kind === "table" && m.info[i].kind === "text") {
        if (!st.lines[i]) {
          st.lines.splice(i, 1);
          changed();
          goLine(i - 1, 0, true);
        }
      } else if (m.editable(i - 1)) {
        const at = st.lines[i - 1].length;
        st.lines.splice(i - 1, 2, st.lines[i - 1] + st.lines[i]);
        changed();
        activate(i - 1, at);
      } else if (!st.lines[i] && prevEditable(i) >= 0) {
        // next to a branch marker: only an empty line can be removed
        const p = prevEditable(i);
        st.lines.splice(i, 1);
        changed();
        activate(p, st.lines[p].length);
      }
    } else if (e.key === "Delete" && atEnd && i < st.lines.length - 1) {
      e.preventDefault();
      const ki = classify(st.lines);
      if (model().editable(i + 1) && (ki[i + 1].kind !== "table" || ki[i].kind !== "text")) {
        const at = st.lines[i].length;
        st.lines.splice(i, 2, st.lines[i] + st.lines[i + 1]);
        changed();
        activate(i, at);
      }
    } else if (e.key === "ArrowUp" && !e.shiftKey && i > 0 && ta.value.slice(0, ta.selectionStart).indexOf("\n") === -1 && ta.scrollHeight <= ta.clientHeight + 4) {
      const p = prevEditable(i);
      if (p < 0) return;
      e.preventDefault();
      goLine(p, Math.min(ta.selectionStart, st.lines[p].length), true);
    } else if (e.key === "ArrowDown" && !e.shiftKey && i < st.lines.length - 1 && ta.scrollHeight <= ta.clientHeight + 4) {
      const n = nextEditable(i);
      if (n < 0) return;
      e.preventDefault();
      goLine(n, Math.min(ta.selectionStart, st.lines[n].length), false);
    } else if (e.key === "ArrowLeft" && atStart && i > 0) {
      const p = prevEditable(i);
      if (p < 0) return;
      e.preventDefault();
      activate(p, st.lines[p].length);
    } else if (e.key === "ArrowRight" && atEnd && i < st.lines.length - 1) {
      const n = nextEditable(i);
      if (n < 0) return;
      e.preventDefault();
      activate(n, 0);
    } else if (e.key === "Escape") {
      e.preventDefault();
      st.active = -1;
      render();
    } else if (e.key === "Tab") {
      e.preventDefault();
      const at = ta.selectionStart;
      st.lines[i] = e.shiftKey ? st.lines[i].replace(/^ {1,2}/, "") : `  ${st.lines[i]}`;
      changed();
      activate(i, Math.max(0, at + (e.shiftKey ? -Math.min(2, (ta.value.match(/^ */)?.[0].length ?? 0)) : 2)));
    }
  }
  // Paste / drop of an image goes through the adapter (./assets.js): file -> ref, inserted as a line.
  const imageFiles = (dt) => [...(dt?.files ?? [])].filter((f) => /^image\//.test(f.type));
  st.notice = null;
  const flash = (msg) => {
    setStatus(msg);
    clearTimeout(st.notice);
    st.notice = setTimeout(() => !st.gone && showState(st.state), 4000);
  };
  st.imageAt = -1; // where the "圖片" menu item wants the picture
  async function addImages(files, startAt) {
    let at = typeof startAt === "number" && startAt >= 0 ? startAt : st.active >= 0 ? st.active : Math.max(0, lastEditable());
    for (const file of files) {
      try {
        const ref = await importImage(file);
        if (st.gone) return;
        at = Math.max(0, Math.min(at, st.lines.length - 1));
        const md = `![${(file.name || "").replace(/\.[^.]+$/, "").replace(/[\[\]]/g, "")}](${ref})`;
        if (!st.lines[at].trim()) st.lines[at] = md;
        else st.lines.splice(++at, 0, md);
        st.active = -1;
        changed();
        render();
      } catch (error) {
        flash(IMAGE_API_AVAILABLE ? "Could not add the image." : "Adding images needs a newer Botling (2.6.0+).");
      }
    }
  }
  fileInput.addEventListener("change", () => {
    const files = imageFiles({ files: fileInput.files });
    fileInput.value = "";
    const at = st.imageAt;
    st.imageAt = -1;
    if (files.length) addImages(files, at);
  });
  st.body.addEventListener("paste", (e) => {
    const files = imageFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    addImages(files);
  });
  st.body.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  st.body.addEventListener("drop", (e) => {
    const files = imageFiles(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    addImages(files);
  });

  const classifyIn = (i) => classify(st.lines)[i].kind !== "text";

  // Rendered links open on a plain click (the line is not being edited); Cmd/Ctrl+click inside the edited line is on its textarea.
  st.body.addEventListener("click", (e) => {
    if (e.defaultPrevented) return; // a link inside the margin's answer was already opened by its own handler (ui-margin.js mdEl)
    const a = e.target.closest?.("a[href]");
    if (!a || !st.body.contains(a)) return;
    e.preventDefault();
    openAnchor(ccb, st.botId, a);
  });

  st.body.addEventListener("mousedown", (e) => {
    if (e.target === st.body || e.target === st.doc || e.target === page) {
      e.preventDefault();
      const last = lastEditable();
      if (last >= 0) goLine(last, st.lines[last].length, true);
    }
  });

  // The words also go to the program part as they are typed (draft.js): this frame can be removed at any moment.
  const ed = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const drafts = draftSender(ccb, () => (st.dirty && st.loaded && !st.gone ? { botId: st.botId, text: text(), base: st.mtime, ed } : null));

  function changed() {
    st.dirty = true;
    showState("dirty");
    clearTimeout(st.timer);
    st.timer = setTimeout(flush, SAVE_MS);
    drafts.touch();
  }

  st.soon = false; // a save was asked for while one was on its way: the next one goes right after it
  async function flush() {
    clearTimeout(st.timer);
    if (st.saving && st.dirty) st.soon = true;
    if (!st.dirty || st.saving || !st.loaded || st.gone) return;
    st.saving = true;
    drafts.cancel();
    const sent = text();
    st.dirty = false;
    showState("saving");
    try {
      const res = await ccb.host.call("write", { botId: st.botId, text: sent, base: st.mtime, ed });
      if (res.saved) {
        st.mtime = res.mtime;
        if (!st.dirty) showState("saved");
        if (!st.dirty) checkCut(sent);
      } else {
        // The note changed on disk since we read it.
        st.dirty = true;
        conflict(res.text, res.mtime);
      }
    } catch (error) {
      st.dirty = true;
      showState("error");
    } finally {
      st.saving = false;
      const next = st.soon;
      st.soon = false;
      if (st.dirty && warn.hidden && st.state !== "error") st.timer = setTimeout(flush, next ? 0 : SAVE_MS);
    }
  }

  function conflict(theirs, theirMtime) {
    clearTimeout(st.timer);
    warn.hidden = false;
    warn.textContent = "This note was changed somewhere else. ";
    const load = document.createElement("button");
    load.textContent = "Load their version";
    load.onclick = () => {
      warn.hidden = true;
      st.mtime = theirMtime;
      st.dirty = false;
      drafts.cancel();
      ccb.host.call("discard", { botId: st.botId }).catch(() => {});
      setText(theirs);
      st.active = -1;
      render();
      showState("saved");
    };
    const keep = document.createElement("button");
    keep.textContent = "Keep mine";
    keep.onclick = () => {
      warn.hidden = true;
      st.mtime = theirMtime;
      st.dirty = true;
      flush();
    };
    warn.append(load, keep);
    showState("dirty");
  }

  async function load(initial) {
    try {
      const view = initial ? ccb.host.call("viewGet", { botId: st.botId }).catch(() => null) : null;
      // the bots of the left column, for the @Name chips (none from an app that cannot say: the names stay text)
      const bots = initial ? Promise.resolve().then(() => ccb.host.call("bots")).then(setBots, () => setBots([])) : null;
      const note = await ccb.host.call("read", { botId: st.botId, initial, ed, ...(!initial && typeof st.mtime === "number" ? { sinceMtime: st.mtime } : {}) });
      if (initial) {
        const v = await view;
        await bots;
        if (v && typeof v === "object") {
          if (v.routes && typeof v.routes === "object" && !Array.isArray(v.routes)) st.sel = { ...v.routes };
          if (v.pos && typeof v.pos === "object") st.pos = v.pos;
          if (v.folds && typeof v.folds === "object" && !Array.isArray(v.folds)) st.folds = { ...v.folds };
        }
      }
      if (st.gone) return;
      if (!initial && (note.unchanged || note.mtime === st.mtime || st.dirty || st.saving || st.drag)) return; // mid-drag: the next poll picks it up
      // Words left unsaved last time are shown again, based on the version they were typed on.
      const left = initial ? note.draft : null;
      st.mtime = left ? left.base : note.mtime;
      setText(left ? left.text : note.text);
      st.dirty = !!left;
      st.loaded = true;
      checkCut(text());
      if (initial) st.active = -1;
      if (st.active >= st.lines.length) st.active = -1;
      render();
      showState("saved");
      if (left) {
        if (left.base === note.mtime) changed();
        else conflict(note.text, note.mtime);
      }
      if (initial) {
        restorePos();
        st.viewReady = true;
        st.viewSent = JSON.stringify(viewNow());
        localize();
      }
    } catch (error) {
      if (initial) setStatus("Could not read the note.", { label: "Retry", run: () => load(true) });
    }
  }

  // Old notes with absolute-path / file:// pictures: the app copies them in and rewrites the links.
  async function localize() {
    const base = st.mtime;
    const res = await localizeNote(base);
    if (!res || st.gone || st.dirty || st.saving || st.mtime !== base) return;
    st.mtime = res.mtime;
    setText(res.text);
    if (st.active >= st.lines.length) st.active = -1;
    render();
  }

  // What the rest of `mount` (ui.js) and the earlier parts' forwarders read through `api`.
  Object.assign(api, {
    keydown, flash, changed, flush, load,
    stopDrafts: drafts.stop,
  });
}
