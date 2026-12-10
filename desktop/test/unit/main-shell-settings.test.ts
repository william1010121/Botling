import { expect, it, vi } from "vitest";
import type { AppTheme } from "../../src/main/app-theme";
import { createShellSettingsSync } from "../../src/main/shell-settings";
import { deferred } from "../kernel-driver";

it("keeps the settings.updated value when the attachment read finishes late", async () => {
  const reply = deferred<AppTheme>();
  const apply = vi.fn();
  const settings = createShellSettingsSync(() => reply.promise, apply);

  const refresh = settings.refresh();
  settings.updated("system");
  expect(apply.mock.calls).toEqual([["system"]]);

  reply.resolve("dark");
  await refresh;
  expect(apply.mock.calls).toEqual([["system"]]);
});

it("supersedes the first attachment as soon as the second one starts", async () => {
  const firstReply = deferred<AppTheme>();
  const secondReply = deferred<AppTheme>();
  const get = vi.fn(() => secondReply.promise).mockReturnValueOnce(firstReply.promise);
  const apply = vi.fn();
  const settings = createShellSettingsSync(get, apply);

  const firstRefresh = settings.refresh();
  const secondRefresh = settings.refresh();
  firstReply.resolve("dark");
  await firstRefresh;
  expect(apply).not.toHaveBeenCalled();

  secondReply.resolve("system");
  await secondRefresh;
  expect(apply.mock.calls).toEqual([["system"]]);
});
