import type { Page } from "playwright-core";

export type PreviewState = { label: string; width: number; contentHeight: number; warnings: string[] };
type Tab = { label: string; targets: number[] };
const selector = '[role="tab"],label[for]';
export const maxTabStates = 8;

// Enumerate combinations for small cards. On larger ones cycle through each group's
// options together so a long first group cannot hide all the other groups.
export async function previewTabs(page: Page) {
  return page.evaluate(async ({ selector, limit }) => {
    await document.fonts.ready;
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    document.documentElement.style.backgroundColor = "var(--bg)";
    const groups = new Map<Element | string, { label: string; index: number }[]>();
    const radios = new Set<HTMLInputElement>();
    const controls = document.querySelectorAll<HTMLElement>(selector);
    for (const [index, control] of controls.entries()) {
      if (control.closest('a[href], [inert], [aria-disabled="true"]') || control.matches(":disabled")) continue;
      const input = control instanceof HTMLLabelElement ? control.control : control;
      const radio = input instanceof HTMLInputElement && input.type === "radio" ? input : null;
      if (radio) {
        if (radio.matches(":disabled") || radios.has(radio)) continue;
        radios.add(radio);
      } else if (control.getAttribute("role") !== "tab" || (control instanceof HTMLLabelElement && control.control) ||
          control instanceof HTMLInputElement || (control instanceof HTMLButtonElement && control.form && control.type !== "button")) continue;
      const key = control.closest('[data-bt-tabs],[role="tablist"]') ?? (radio?.name || control.parentElement!);
      const group = groups.get(key) ?? [];
      const name = control.getAttribute("aria-label") || control.textContent || radio?.value || "";
      const label = name.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 80) || `Tab ${group.length + 1}`;
      group.push({ label, index });
      groups.set(key, group);
    }
    const lists = [...groups.values()].filter(group => group.length > 1);
    const count = lists.reduce((n, group) => n * group.length, 1);
    const tabs: Tab[] = [];
    if (!lists.length) return { tabs, capped: false };
    const seen = new Set<string>();
    const add = (choices: { label: string; index: number }[]) => {
      const targets = choices.map(choice => choice.index);
      const key = targets.join(",");
      if (seen.has(key)) return;
      seen.add(key);
      tabs.push({ label: choices.map(choice => choice.label).join(" / ").slice(0, 160), targets });
    };
    if (count > limit) {
      const rounds = Math.min(limit, Math.max(...lists.map(group => group.length)));
      for (let i = 0; i < rounds; i++) add(lists.map(group => group[i % group.length]));
    }
    for (let i = 0; i < count && tabs.length < limit; i++) {
      let index = i;
      add(lists.map(group => {
        const choice = group[index % group.length];
        index = Math.floor(index / group.length);
        return choice;
      }));
    }
    return { tabs, capped: count > limit };
  }, { selector, limit: maxTabStates });
}

export async function measurePreview(page: Page, tab?: Tab) {
  return page.evaluate(async ({ selector, targets }) => {
    const controls = document.querySelectorAll<HTMLElement>(selector);
    for (const index of targets) {
      const control = controls[index];
      if (!control?.isConnected) throw new Error("Preview tab disappeared.");
      control.click();
      if (control.matches('[role="tab"]:not(label):not(input)')) control.focus({ preventScroll: true });
    }
    await document.fonts.ready;
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const root = document.documentElement;
    const body = document.body;
    const bodyEnd = body.getBoundingClientRect().top + scrollY + body.scrollHeight + parseFloat(getComputedStyle(root).paddingBottom);
    const width = Math.max(root.scrollWidth, body.scrollWidth);
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let textOverflow = false;
    let clipped = false;
    const checked = new Set<Element>();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      if (Array.from(range.getClientRects()).some(rect => rect.left < -1 || rect.right > innerWidth + 1)) textOverflow = true;
      for (let box = node.parentElement; box && !checked.has(box); box = box.parentElement) {
        checked.add(box);
        const style = getComputedStyle(box);
        if ((["hidden", "clip"].includes(style.overflowX) && box.scrollWidth > box.clientWidth + 1) ||
            (["hidden", "clip"].includes(style.overflowY) && box.scrollHeight > box.clientHeight + 1)) clipped = true;
      }
      if (textOverflow && clipped) break;
    }
    return { height: Math.ceil(Math.max(root.getBoundingClientRect().height, bodyEnd)), width, textOverflow, clipped };
  }, { selector, targets: tab?.targets ?? [] });
}

export type PreviewShot = { label: string; width: number; png: string };

// Compose in a blank page so author scripts cannot intercept pixels or influence the labels.
// One PNG keeps the same delivery path on all engines, including file offload.
export async function contactSheet(page: Page, shots: PreviewShot[], limit: number) {
  const sheet = await page.evaluate(async ({ shots, limit }) => {
    const images = await Promise.all(shots.map(async shot => {
      const image = new Image();
      image.src = "data:image/png;base64," + shot.png;
      await image.decode();
      return image;
    }));
    const rows = shots.length / 2;
    const offsets = [0];
    for (let i = 0; i < rows; i++) offsets.push(offsets[i] + 32 + Math.max(images[i].height, images[i + rows].height));
    const width = shots[0].width + 8 + shots[rows].width;
    const height = offsets[rows];
    const canvas = document.createElement("canvas");
    for (let scale = Math.min(1, 4000 / height); scale > 0.05; scale *= 0.7) {
      canvas.width = Math.ceil(width * scale);
      canvas.height = Math.ceil(height * scale);
      const ctx = canvas.getContext("2d")!;
      ctx.scale(scale, scale);
      ctx.fillStyle = "#e8ebef";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#20232a";
      ctx.font = "bold 15px system-ui";
      shots.forEach((shot, i) => {
        const x = i < rows ? 0 : shots[0].width + 8;
        const y = offsets[i % rows];
        ctx.fillText(`${shot.width}px · ${shot.label}`, x + 6, y + 21, shot.width - 12);
        ctx.drawImage(images[i], x, y + 32);
      });
      const png = canvas.toDataURL().split(",")[1];
      if (png && png.length <= limit * 4 / 3) return { png, screenshotHeight: canvas.height };
    }
    throw new Error("Preview exceeds image size limit.");
  }, { shots, limit });
  return { png: Buffer.from(sheet.png, "base64"), screenshotHeight: sheet.screenshotHeight };
}
