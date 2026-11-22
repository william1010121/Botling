// The prefs the compact chrome adds to settings.json (part A): chatStyle (Bubble, the default, or Board: the notes board, drawn by the chat),
// titleBar (auto-hide/always) and rightPanelPinned (the old right column, brought back by "Pin as right panel"). Defaults are not stored; a
// bad value reads as the default. The old Bubble/Flat pref's "flat" (the Flat style is gone) reads as Bubble and is dropped on the next save.
import { describe, expect, it } from "vitest";
import { applySetting, settingsView } from "../../src/core/settings";
import { SettingsChange, SettingsView } from "../../src/contract";

describe("compact chrome prefs", () => {
  it("default to Bubble, auto-hide and no pinned panel", () => {
    expect(settingsView({})).toMatchObject({ chatStyle: "bubble", titleBar: "auto", rightPanelPinned: false });
    expect(SettingsView.parse(settingsView({}))).toMatchObject({ chatStyle: "bubble", titleBar: "auto", rightPanelPinned: false });
  });

  it("are saved under their own keys and read back", () => {
    const raw = applySetting(applySetting(applySetting({}, { key: "chatStyle", value: "board" }), { key: "titleBar", value: "always" }), { key: "rightPanelPinned", value: true });
    expect(raw).toMatchObject({ chatStyle: "board", titleBar: "always", rightPanelPinned: true });
    expect(settingsView(raw)).toMatchObject({ chatStyle: "board", titleBar: "always", rightPanelPinned: true });
  });

  it("store nothing when set back to the default", () => {
    const raw = { chatStyle: "board", titleBar: "always", rightPanelPinned: true };
    const cleared = applySetting(applySetting(applySetting(raw, { key: "chatStyle", value: "bubble" }), { key: "titleBar", value: "auto" }), { key: "rightPanelPinned", value: false });
    expect(cleared.chatStyle ?? null).toBeNull();
    expect(cleared.titleBar ?? null).toBeNull();
    expect(cleared.rightPanelPinned ?? null).toBeNull();
    expect(settingsView(cleared)).toMatchObject({ chatStyle: "bubble", titleBar: "auto", rightPanelPinned: false });
  });

  it("read a value that is not one of the choices as the default, and the wire refuses it", () => {
    expect(settingsView({ chatStyle: "comic", titleBar: 3, rightPanelPinned: "yes" })).toMatchObject({ chatStyle: "bubble", titleBar: "auto", rightPanelPinned: false });
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "comic" }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "titleBar", value: "never" }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "rightPanelPinned", value: "yes" }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "board" }).success).toBe(true);
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "bubble" }).success).toBe(true);
  });
});

describe("a settings.json written when the chat still had a Flat style", () => {
  for (const chatStyle of ["flat", "Board", "comic", 3, null, "constructor", "__proto__"]) {
    it(`reads with chatStyle ${JSON.stringify(chatStyle)} as Bubble (no error), and the wire no longer takes "flat"`, () => {
      const view = settingsView({ chatStyle, titleBar: "always" });
      expect(view.chatStyle).toBe("bubble");
      expect(view.titleBar).toBe("always");
      expect(SettingsView.parse(view)).toEqual(view);
    });
  }

  it("drops a leftover \"flat\" on the next save, keeps a chosen \"board\", and keeps what else the file held", () => {
    const saved = applySetting({ chatStyle: "flat", titleBar: "always", appTheme: "light" }, { key: "rightPanelPinned", value: true });
    expect("chatStyle" in saved).toBe(false);
    expect(saved).toMatchObject({ titleBar: "always", appTheme: "light", rightPanelPinned: true });
    expect(applySetting({ chatStyle: "board" }, { key: "rightPanelPinned", value: true })).toMatchObject({ chatStyle: "board", rightPanelPinned: true });
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "flat" }).success).toBe(false);
  });
});
