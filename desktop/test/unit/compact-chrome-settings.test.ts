// The prefs the compact chrome adds to settings.json (part A): chatStyle (Bubble/Flat, drawn by the chat), titleBar (auto-hide/always) and
// rightPanelPinned (the old right column, brought back by "Pin as right panel"). Defaults are not stored; a bad value reads as the default.
import { describe, expect, it } from "vitest";
import { applySetting, settingsView } from "../../src/core/settings";
import { SettingsChange, SettingsView } from "../../src/contract";

describe("compact chrome prefs", () => {
  it("default to Bubble, auto-hide and no pinned panel", () => {
    expect(settingsView({})).toMatchObject({ chatStyle: "bubble", titleBar: "auto", rightPanelPinned: false });
    expect(SettingsView.parse(settingsView({}))).toMatchObject({ chatStyle: "bubble", titleBar: "auto", rightPanelPinned: false });
  });

  it("are saved under their own keys and read back", () => {
    const raw = applySetting(applySetting(applySetting({}, { key: "chatStyle", value: "flat" }), { key: "titleBar", value: "always" }), { key: "rightPanelPinned", value: true });
    expect(raw).toMatchObject({ chatStyle: "flat", titleBar: "always", rightPanelPinned: true });
    expect(settingsView(raw)).toMatchObject({ chatStyle: "flat", titleBar: "always", rightPanelPinned: true });
  });

  it("store nothing when set back to the default", () => {
    const raw = { chatStyle: "flat", titleBar: "always", rightPanelPinned: true };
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
    expect(SettingsChange.safeParse({ key: "chatStyle", value: "flat" }).success).toBe(true);
  });
});
