// Commands that report or freeze what the app window looks like: a component's report, a note snapshot, "Not right"
// feedback. The picture is always taken here (a page cannot hand in its own). Code moved verbatim from main.ts.
import type { WebContents } from "electron";
import type { Command, ResponseEnvelope } from "../../contract";
import { shotFor, windowPicture } from "../window-shot";
import type { CommandHandlers, MainCommandContext } from "./context";

export function captureCommands(ctx: MainCommandContext): CommandHandlers {
  const { core, note } = ctx;

  /**
   * A component card's report: the card as it looks now (1.x's `snapshot(of:in:)`), taken from the app's
   * window at `rect`, goes to the core with the user's words and pictures. A page cannot supply its own.
   */
  async function reportComponent(cmd: Extract<Command, { type: "component.report" }>, sender: WebContents): Promise<unknown> {
    const { screenshot: _ignored, ...rest } = cmd;
    const screenshot = cmd.rect ? await shotFor(sender, cmd.rect, rest, "component report", note) : undefined;
    return core.call({ ...rest, ...(screenshot ? { screenshot } : {}) });
  }

  /**
   * A plugin frame's `ccb.snapshot` (the Note tab's "freeze to image"): that part of the app's window, taken here (a page
   * cannot hand in its own), as PNG, or JPEG when the PNG is past what a note takes as bytes; the core keeps it in the note.
   */
  async function noteSnapshot(cmd: Extract<Command, { type: "plugins.noteSnapshot" }>, sender: WebContents, via?: { plugin: string }): Promise<unknown> {
    const { picture: _ignored, ...rest } = cmd;
    let picture: { base64: string; name: string } | undefined;
    try {
      const rect = { x: Math.max(0, Math.round(cmd.rect.x)), y: Math.max(0, Math.round(cmd.rect.y)), width: Math.max(1, Math.round(cmd.rect.width)), height: Math.max(1, Math.round(cmd.rect.height)) };
      const image = await windowPicture(sender, rect);
      if (!image.isEmpty()) {
        const png = image.toPNG();
        picture = png.length <= 2_400_000 ? { base64: png.toString("base64"), name: "card.png" } : { base64: image.toJPEG(85).toString("base64"), name: "card.jpg" };
      }
    } catch (error) {
      note(`note snapshot: no picture (${(error as Error).message})`);
    }
    const payload = { ...rest, ...(picture ? { picture } : {}) };
    if (!via) return core.call(payload);
    const coreRequest = core.request as (cmd: Command, id?: string, via?: { plugin: string }) => Promise<ResponseEnvelope>;
    const response = await coreRequest.call(core, payload, undefined, via);
    if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
    return response.result;
  }

  /** "Not right" on a reply: the chat as you saw it (its frame's rect), then the core sends the report. */
  async function withScreenshot(cmd: Extract<Command, { type: "chat.feedback" }>, sender: WebContents): Promise<unknown> {
    const { screenshot: _ignored, ...rest } = cmd;
    const screenshot = await shotFor(sender, cmd.rect, rest, "feedback", note);
    return core.call({ ...rest, ...(screenshot ? { screenshot } : {}) });
  }

  return {
    "component.report": (cmd, sender) => reportComponent(cmd, sender),
    "plugins.noteSnapshot": (cmd, sender, via) => noteSnapshot(cmd, sender, via),
    "chat.feedback": (cmd, sender) => withScreenshot(cmd, sender),
  };
}
