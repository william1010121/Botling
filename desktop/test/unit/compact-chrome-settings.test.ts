// The prefs the compact chrome adds to settings.json (part A): titleBar (auto-hide/always) and rightPanelPinned (the old right column,
// brought back by "Pin as right panel"). Defaults are not stored; a bad value reads as the default. The old Bubble/Flat `chatStyle` pref is
// gone (the chat has one look, the notes board): a settings.json that still has it must read, parse and save without it, never fail.
import { describe, expect, it } from "vitest";
import { applySetting, settingsView } from "../../src/core/settings";
import { SettingsChange, SettingsView } from "../../src/contract";

describe("compact chrome prefs", () => {
  it("default to auto-hide and no pinned panel", () => {
    expect(settingsView({})).toMatchObject({ titleBar: "auto", rightPanelPinned: false });
    expect(SettingsView.parse(settingsView({}))).toMatchObject({ titleBar: "auto", rightPanelPinned: false });
  });

  it("are saved under their own keys and read back", () => {
    const raw = applySetting(applySetting({}, { key: "titleBar", value: "always" }), { key: "rightPanelPinned", value: true });
    expect(raw).toMatchObject({ titleBar: "always", rightPanelPinned: true });
    expect(settingsView(raw)).toMatchObject({ titleBar: "always", rightPanelPinned: true });
  });

  it("store nothing when set back to the default", () => {
    const raw = { titleBar: "always", rightPanelPinned: true };
    const cleared = applySetting(applySetting(raw, { key: "titleBar", value: "auto" }), { key: "rightPanelPinned", value: false });
    expect(cleared.titleBar ?? null).toBeNull();
    expect(cleared.rightPanelPinned ?? null).toBeNull();
    expect(settingsView(cleared)).toMatchObject({ titleBar: "auto", rightPanelPinned: false });
  });

  it("read a value that is not one of the choices as the default, and the wire refuses it", () => {
    expect(settingsView({ titleBar: 3, rightPanelPinned: "yes" })).toMatchObject({ titleBar: "auto", rightPanelPinned: false });
    expect(SettingsChange.safeParse({ key: "titleBar", value: "never" }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "rightPanelPinned", value: "yes" }).success).toBe(false);
  });
});

describe("a settings.json written when the chat still had a Flat style", () => {
  for (const chatStyle of ["flat", "bubble", "comic", 3, null]) {
    it(`reads with chatStyle ${JSON.stringify(chatStyle)} as if it were not there (no error, no such field in the view)`, () => {
      const view = settingsView({ chatStyle, titleBar: "always" });
      expect(view.titleBar).toBe("always");
      expect("chatStyle" in view).toBe(false);
      expect(SettingsView.parse(view)).toEqual(view);
    });
  }

  it("drops the leftover key on the next save, and keeps what else the file held", () => {
    const saved = applySetting({ chatStyle: "flat", titleBar: "always", appTheme: "light" }, { key: "rightPanelPinned", value: true });
    expect("chatStyle" in saved).toBe(false);
    expect(saved).toMatchObject({ titleBar: "always", appTheme: "light", rightPanelPinned: true });
  });

  it("no longer takes the change over the wire (nothing in the app sends it)", () => {
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "flat" }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "bubble" }).success).toBe(false);
  });
});
