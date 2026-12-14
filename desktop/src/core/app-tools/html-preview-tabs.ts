import type { Page } from "playwright-core";

export type PreviewState = { label: string; width: number; contentHeight: number; warnings: string[] };
/** `name` is the control's own text, matched again before each click; `label` is what the sheet shows. */
type Target = { index: number; name: string; label: string };
export type PreviewTab = { label: string; targets: Target[] };
const selector = '[role="tab"],label[for]';
// One state per tab of every group (the kit allows 10 per group), a nested group's default tab shared with its outer tab.
export const maxTabStates = 12;

/**
 * Every tab at least once: one state per tab per group. A group nested in another group's panel is shown
 * by first clicking the outer tab whose panel holds it (found with checkVisibility), so its default tab is
 * already in that outer state and is not taken twice. Over the cap each group keeps a share, round robin.
 */
export async function previewTabs(page: Page) {
  return page.evaluate(async ({ selector, limit }) => {
    // Kept the same in measurePreview: each page callback is serialized on its own (and the page's CSP has no eval).
    const nameOf = (control: HTMLElement) => {
      const input = control instanceof HTMLLabelElement ? control.control : control;
      const radio = input instanceof HTMLInputElement && input.type === "radio" ? input : null;
      const name = control.getAttribute("aria-label") || control.textContent || radio?.value || "";
      return name.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 80);
    };
    await document.fonts.ready;
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    document.documentElement.style.backgroundColor = "var(--bg)";
    type Group = { scope: Element; first: HTMLElement; tabs: Target[]; selected: number; path: Target[]; shared: boolean };
    const groups = new Map<Element | string, Group>();
    const radios = new Set<HTMLInputElement>();
    const controls = Array.from(document.querySelectorAll<HTMLElement>(selector));
    for (const [index, control] of controls.entries()) {
      // Never follow links, never act on inert or disabled controls.
      if (control.closest('a[href], [inert], [aria-disabled="true"]') || control.matches(":disabled")) continue;
      const input = control instanceof HTMLLabelElement ? control.control : control;
      const radio = input instanceof HTMLInputElement && input.type === "radio" ? input : null;
      if (radio) {
        if (radio.matches(":disabled") || radios.has(radio)) continue;
        radios.add(radio);
      } else if (control.getAttribute("role") !== "tab" || (control instanceof HTMLLabelElement && control.control) ||
          // A button in a form submits unless its type is "button": never click it.
          control instanceof HTMLInputElement || (control instanceof HTMLButtonElement && control.form && control.type !== "button")) continue;
      const key = control.closest('[data-bt-tabs],[role="tablist"]') ?? (radio?.name || control.parentElement!);
      const group = groups.get(key) ?? {
        scope: control.closest("[data-bt-tabs]") ?? (key instanceof Element ? key.parentElement : control.parentElement) ?? document.body,
        first: control, tabs: [], selected: 0, path: [], shared: false,
      };
      if (radio?.checked || control.getAttribute("aria-selected") === "true") group.selected = group.tabs.length;
      const name = nameOf(control);
      group.tabs.push({ index, name, label: name || `Tab ${group.tabs.length + 1}` });
      groups.set(key, group);
    }
    const visible = (element: Element) => typeof element.checkVisibility === "function"
      ? element.checkVisibility() : element.getClientRects().length > 0;
    const click = (targets: Target[]) => { for (const target of targets) controls[target.index].click(); };
    const parents = new Map<Group, Group>();
    const lists = [...groups.values()].filter(group => group.tabs.length > 1);
    const depth = new Map(lists.map(group => {
      const outer = lists.filter(other => other !== group && other.scope !== group.scope && other.scope.contains(group.scope));
      if (outer.length) parents.set(group, outer.reduce((a, b) => a.scope.contains(b.scope) ? b : a));
      return [group, outer.length] as const;
    }));
    // Outer groups first (stable, so document order stays within a level): a path is built on its parent's path.
    lists.sort((a, b) => depth.get(a)! - depth.get(b)!);
    let shown = false;
    for (const group of lists) {
      const parent = parents.get(group);
      if (!parent) {
        group.shared = shown && visible(group.first);
        shown = true;
        continue;
      }
      group.path = parent.path;
      for (const tab of parent.tabs) {
        click([...parent.path, tab]);
        if (!visible(group.first)) continue;
        group.path = [...parent.path, tab];
        group.shared = true;
        break;
      }
    }
    if (parents.size) for (const group of lists) click([group.tabs[group.selected]]);
    const candidates = lists.map(group => group.tabs
      .filter((_tab, i) => !group.shared || i !== group.selected)
      .map(tab => ({ label: [...group.path, tab].map(t => t.label).join(" / ").slice(0, 160), targets: [...group.path, tab] })));
    const total = candidates.reduce((n, list) => n + list.length, 0);
    const quota = candidates.map(() => 0);
    for (let round = 0, left = limit; left > 0 && candidates.some((list, i) => quota[i] < list.length); round++) {
      for (const [i, list] of candidates.entries()) if (left > 0 && round < list.length) { quota[i]++; left--; }
    }
    return { tabs: candidates.flatMap((list, i) => list.slice(0, quota[i])), total };
  }, { selector, limit: maxTabStates });
}

export async function measurePreview(page: Page, tab?: PreviewTab) {
  return page.evaluate(async ({ selector, targets }) => {
    // Kept the same in previewTabs: each page callback is serialized on its own (and the page's CSP has no eval).
    const nameOf = (control: HTMLElement) => {
      const input = control instanceof HTMLLabelElement ? control.control : control;
      const radio = input instanceof HTMLInputElement && input.type === "radio" ? input : null;
      const name = control.getAttribute("aria-label") || control.textContent || radio?.value || "";
      return name.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 80);
    };
    const controls = Array.from(document.querySelectorAll<HTMLElement>(selector));
    const warnings: string[] = [];
    for (const target of targets) {
      let control: HTMLElement | undefined = controls[target.index];
      // An author script may rebuild the tab bar between states. Find the tab by its text, never click a stranger.
      if (!control || nameOf(control) !== target.name) {
        control = target.name ? controls.find(other => nameOf(other) === target.name) : undefined;
        warnings.push(control ? `Tab ${JSON.stringify(target.label)} moved; matched it by its label.`
          : `Tab ${JSON.stringify(target.label)} disappeared; this state was taken without clicking it.`);
        if (!control) continue;
      }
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
      // Visually hidden text (a 1×1 clipped box, or moved wholly off screen) is meant to be out of view.
      const own = node.parentElement?.getBoundingClientRect();
      if (!own || own.width <= 1 || own.height <= 1) continue;
      range.selectNodeContents(node);
      if (Array.from(range.getClientRects()).some(rect => rect.right > 1 && rect.left < innerWidth - 1 &&
          (rect.left < -1 || rect.right > innerWidth + 1))) textOverflow = true;
      for (let box = node.parentElement; box && !checked.has(box); box = box.parentElement) {
        checked.add(box);
        if (box.clientWidth <= 1 || box.clientHeight <= 1) continue;
        const style = getComputedStyle(box);
        if ((["hidden", "clip"].includes(style.overflowX) && box.scrollWidth > box.clientWidth + 1) ||
            (["hidden", "clip"].includes(style.overflowY) && box.scrollHeight > box.clientHeight + 1)) clipped = true;
      }
      if (textOverflow && clipped) break;
    }
    return { height: Math.ceil(Math.max(root.getBoundingClientRect().height, bodyEnd)), width, textOverflow, clipped, warnings };
  }, { selector, targets: tab?.targets ?? [] });
}

export type PreviewShot = { label: string; height: number; png: string };
export type PreviewSheet = { width: number; height: number; scale: number };
const sheetHeight = 4000;
const caption = 32;

// Compose in a blank page so author scripts cannot intercept pixels or influence the labels.
// One PNG keeps the same delivery path on all engines, including file offload. Only 728px states go in:
// one column keeps text legible after the model's own downscale; every height is also in states[].
export async function contactSheet(page: Page, shots: PreviewShot[], width: number, limit: number) {
  const height = shots.reduce((sum, shot) => sum + caption + shot.height, 0);
  const scale = Math.min(1, sheetHeight / height);
  const sheet = await page.evaluate(async ({ shots, width, height, scales, caption, limit }) => {
    const images = await Promise.all(shots.map(async shot => {
      const image = new Image();
      image.src = "data:image/png;base64," + shot.png;
      await image.decode();
      return image;
    }));
    const canvas = document.createElement("canvas");
    // One retry at a smaller scale. The cap counts the base64 string handed back to Node.
    for (const scale of scales) {
      canvas.width = Math.ceil(width * scale);
      canvas.height = Math.ceil(height * scale);
      const ctx = canvas.getContext("2d")!;
      ctx.scale(scale, scale);
      ctx.fillStyle = "#e8ebef";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#20232a";
      ctx.font = "bold 15px system-ui";
      let y = 0;
      shots.forEach((shot, i) => {
        ctx.fillText(`${width}px · ${shot.label}`, 6, y + 21, width - 12);
        ctx.drawImage(images[i], 0, y + caption);
        y += caption + shot.height;
      });
      const png = canvas.toDataURL().split(",")[1];
      if (png && png.length <= limit * 4 / 3) return { png, width: canvas.width, height: canvas.height, scale };
    }
    throw new Error("Preview exceeds image size limit.");
  }, { shots, width, height, scales: [scale, scale * 0.7], caption, limit });
  const { png, ...size } = sheet;
  return { png: Buffer.from(png, "base64"), sheet: { ...size, scale: Math.round(size.scale * 100) / 100 } satisfies PreviewSheet };
}
