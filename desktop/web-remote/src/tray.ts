// Remote v1 page (docs/remote-v1.md): how pictures look and are chosen. `shots` is a row of 64 px thumbnails, used above
// the composer (with remove, progress, done, tap to retry) and in this device's message bubbles; `Tray` is the composer's
// + button, its hidden file input and the row. Paste is wired by the composer itself (`pastedPictures`).
import { h, svg, sync } from "./dom";

const PATH = {
  plus: "M12 5v14M5 12h14",
  cross: "M6 6l12 12M18 6L6 18",
  retry: "M20 12a8 8 0 11-3-6.2M20 4v5h-5",
  check: "m5 12.5 4.5 4.5L19 7.5",
  photo: "M4 5h16v14H4zM4 16l5-5 5 5 2-2 4 4M15 9h.01",
};

export interface Shot {
  key: string;
  name: string;
  /** A `data:` URL; none: the picture icon and the name. */
  thumb?: string | undefined;
  /** 0–100 while it uploads. */
  progress?: number | undefined;
  done?: boolean | undefined;
  /** Being made small on the phone. */
  preparing?: boolean | undefined;
  /** Why it did not upload; with `retry`, a tap tries again. */
  error?: string | undefined;
  retry?: { label: string; run(): void } | undefined;
  remove?: { label: string; run(): void } | undefined;
}

export function shot(item: Shot): HTMLElement {
  const picture = item.preparing ? h("span", { class: "shot-wait" })
    : item.thumb ? h("img", { src: item.thumb, alt: item.name })
      : h("span", { class: "shot-none" }, svg(PATH.photo, item.name), h("span", { class: "shot-name" }, item.name));
  const bar = item.progress === undefined || item.done || item.error !== undefined ? null
    : h("progress", { class: "shot-bar", max: "100", value: String(item.progress) });
  const failed = item.error === undefined ? null
    : h("button", { class: "shot-retry", type: "button", title: item.retry?.label ?? item.error, "aria-label": item.retry?.label ?? item.error, disabled: !item.retry, onclick: () => item.retry?.run() },
      svg(PATH.retry, item.error));
  const remove = item.remove ? h("button", { class: "shot-remove", type: "button", title: item.remove.label, "aria-label": item.remove.label, onclick: () => item.remove!.run() },
    svg(PATH.cross, item.remove.label)) : null;
  return h("span", { class: `shot${item.error !== undefined ? " failed" : ""}${item.done ? " done" : ""}`, "data-shot": item.key, title: item.error ?? item.name },
    picture, bar, item.done ? h("span", { class: "shot-ok" }, svg(PATH.check, item.name)) : null, failed, remove);
}

export const shots = (items: readonly Shot[]): HTMLElement => h("div", { class: "shots" }, ...items.map(shot));

/** The picture files in a paste (empty: the paste is words, left to the browser). */
export function pastedPictures(event: Event): File[] {
  const data = (event as ClipboardEvent).clipboardData;
  return Array.from(data?.files ?? []).filter((file) => file.type.startsWith("image/"));
}

export class Tray {
  readonly row = h("div", { class: "shots tray" });
  readonly plus: HTMLButtonElement;
  readonly input = h("input", { class: "pick-pictures", type: "file", accept: "image/*", multiple: true });
  private drawn = "";

  constructor(label: string, chosen: (files: File[]) => void) {
    this.plus = h("button", { class: "plus", type: "button", title: label, "aria-label": label, onclick: () => this.input.click() }, svg(PATH.plus, label));
    this.input.hidden = true;
    this.input.addEventListener("change", () => {
      const files = Array.from(this.input.files ?? []);
      // Cleared, so the same photo can be chosen again after it was removed.
      this.input.value = "";
      if (files.length) chosen(files);
    });
    this.plus.hidden = true;
    this.row.hidden = true;
  }

  /** `chat` keys the row: another chat's thumbnails (and their buttons) are never kept. */
  show(chat: string, items: readonly Shot[], takes: boolean): void {
    this.plus.hidden = !takes;
    this.row.hidden = !items.length;
    if (chat !== this.drawn) this.row.replaceChildren();
    this.drawn = chat;
    sync(this.row, items.map(shot));
  }
}
