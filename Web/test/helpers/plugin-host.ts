import { Composer } from "../../src/composer";
import { PluginHost, type PluginSpec } from "../../src/plugins";
import type { MessageView } from "../../src/types";

export function message(overrides: Partial<MessageView>): MessageView {
  return {
    id: "m1", role: "bot", text: "", stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, display: null,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
    ...overrides,
  };
}

export function spec(name: string, overrides: Partial<PluginSpec> = {}): PluginSpec {
  return { name, version: "1.0.0", source: "", styles: [], settings: {}, commands: [], ...overrides };
}

export function createPluginHost(redraw: () => void) {
  document.body.innerHTML = "";
  const slot = document.createElement("div");
  document.body.append(slot);
  const composer = new Composer(slot);
  const host = new PluginHost({
    composer: {
      element: composer.root,
      view: composer.view,
      getText: () => composer.text,
      insert: (text) => composer.insert(text),
      addExtension: (extension) => composer.addExtension(extension),
      showPopover: (content) => composer.showPopover(content),
      mentionSource: (source) => composer.addMentionSource(source),
      chips: { add: (chip) => composer.addChip(chip), list: () => composer.chipsHere() },
    },
    redraw,
  });
  composer.onKey = (event) => host.handleKey(event);
  composer.onPaste = (event) => host.handlePaste(event);
  return { host, composer };
}
