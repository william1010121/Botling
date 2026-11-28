// One pending shell request per original card, including while the approval sheet is open.
export class SourcePreviewRuns extends EventTarget {
  private readonly pending = new Map<string, string>();
  busy(key: string) { return this.pending.has(key); }
  begin(key: string) {
    const request = crypto.randomUUID();
    this.pending.set(key, request);
    this.changed();
    return request;
  }
  settle(request: string) {
    for (const [key, id] of this.pending) {
      if (id !== request) continue;
      this.pending.delete(key);
      this.changed();
      break;
    }
  }
  clear() { this.pending.clear(); this.changed(); }
  changed() { this.dispatchEvent(new Event("change")); }
}

// The host only retains a subscription while the control is actually in the document.
// Library code can keep a detached preview or move it between its own containers.
const controls = new WeakMap<HTMLElement, { connect(): void; disconnect(): void }>();
export function previewControl(runs: SourcePreviewRuns, button: HTMLButtonElement, update: () => boolean) {
  const tag = "botling-source-preview-control";
  if (!customElements.get(tag)) customElements.define(tag, class extends HTMLElement {
    connectedCallback() { controls.get(this)?.connect(); }
    disconnectedCallback() { controls.get(this)?.disconnect(); }
  });
  const control = document.createElement(tag);
  const refresh = () => { if (!update()) runs.removeEventListener("change", refresh); };
  controls.set(control, {
    connect() { runs.addEventListener("change", refresh); refresh(); },
    disconnect() { runs.removeEventListener("change", refresh); },
  });
  control.append(button);
  return control;
}
