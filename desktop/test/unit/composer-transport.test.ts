// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import type { ShellMessage } from '../../src/renderer/chat-frame/protocol';
const port = vi.hoisted(() => ({ receive: (_message: ShellMessage) => {}, sent: [] as any[], native: undefined as undefined | {
  attachFile: (file: File, botID: string) => Promise<boolean>;
  attachClipboardImage?: (name: string, bytes: ArrayBuffer, botID: string) => Promise<void>;
} }));
vi.mock('../../src/renderer/chat-frame/transport', () => ({
  onTransportDisconnect: () => () => {},
  fromShell: (receive: typeof port.receive) => { port.receive = receive; return () => {}; },
  toShell: (message: unknown) => { port.sent.push(message); return true; },
  get nativeChat() { return port.native; },
}));
import { ClipboardImageName, stagedName } from '../../src/contract/clipboard-image';
import { UploadQueue } from '../../src/renderer/chat-frame/upload-queue';
import { composerHost } from '../../../Web/src/composer-host';
import { readOriginal } from '../../src/renderer/chat-frame/composer-transport';
beforeEach(() => {
  port.sent.length = 0; port.native = undefined; document.body.innerHTML = '<div class="composer"></div>';
  document.documentElement.dataset.chat = 'A';
  port.receive({ botling: 'state', state: { botID: 'A' } } as ShellMessage);
});
const reply = (message: any, ok = true, error = 'backend refused') => port.receive({ botling: 'composerResult', requestID: message.action.requestID, ok, ...(!ok ? { error } : {}) });
it('waits for backend acceptance, ignores unrelated acknowledgements and never waits for model output', async () => {
  let accepted = false;
  const start = performance.now();
  const pending = composerHost!.send({ type: 'send', botID: 'A', text: 'hello' }).then(() => { accepted = true; });
  const enqueued = performance.now(); expect(port.sent).toHaveLength(1);
  port.receive({ botling: 'composerResult', requestID: 'unrelated', ok: true }); await Promise.resolve(); expect(accepted).toBe(false);
  // CS-08: fixed delay kept — "an unrelated acknowledgement does not settle the send" is a no-event window; the positive marker is the real reply right after it.
  await new Promise(resolve => setTimeout(resolve, 35)); expect(accepted).toBe(false);
  reply(port.sent[0]); await pending; expect(accepted).toBe(true);
  console.log(`Simulated transport: request enqueue ${(enqueued - start).toFixed(1)} ms; delayed acceptance ${(performance.now() - start).toFixed(1)} ms; no model response emitted`);
});
it("sends a /workflow line as plain text with no coordinator (Workflow mode was removed)", async () => {
  const pending = composerHost!.send({ type: "send", botID: "A", text: "/workflow Review" });
  const packet = port.sent.at(-1);
  expect(packet.action).toMatchObject({ type: "send", botID: "A", text: "/workflow Review" });
  expect(packet.action).not.toHaveProperty("coordinator");
  reply(packet);
  await pending;
});


it('shows an attachment before reading, preserves its bytes, retains failures and retries explicitly', async () => {
  const bytes = new Uint8Array([0, 1, 2, 254, 255]);
  composerHost!.upload!(new File([bytes], 'original.png', { type: 'image/png' }));
  expect(document.querySelector('.composer-upload-status')!.textContent).toContain('Queued');
  expect(port.sent).toHaveLength(0);
  await vi.waitFor(() => expect(port.sent).toHaveLength(1));
  expect(port.sent[0].action.base64).toBe('AAEC/v8='); expect(port.sent[0].action.botID).toBe('A');
  await expect(composerHost!.send({ type: 'send', botID: 'A', text: 'with image' })).rejects.toThrow('pending attachments');
  reply(port.sent[0], false);
  await vi.waitFor(() => expect(document.querySelector('.composer-upload-status')!.textContent).toContain('backend refused'));
  document.documentElement.dataset.chat = 'B';
  document.querySelector<HTMLButtonElement>('.composer-upload-status button')!.click();
  await vi.waitFor(() => expect(port.sent).toHaveLength(2)); expect(port.sent[1].action.botID).toBe('A');
  reply(port.sent[1]); await vi.waitFor(() => expect(document.querySelector('.composer-upload-status')!.textContent).toBe(''));
});
it('measures a bounded image read/encode without altering the original', async () => {
  const bytes = new Uint8Array(1024 * 1024).fill(91); const start = performance.now();
  const encoded = await readOriginal(new File([bytes], 'large.png', { type: 'image/png' }));
  expect(atob(encoded).length).toBe(bytes.length); expect(atob(encoded).charCodeAt(0)).toBe(91);
  console.log(`1 MiB asynchronous FileReader/base64: ${(performance.now() - start).toFixed(1)} ms`);
});
it('a dropped file on disk is attached by its path (nothing read); one without a path is read as before', async () => {
  const attachFile = vi.fn(async (file: File) => file.name === 'on-disk.mov');
  const attachClipboardImage = vi.fn(async () => {});
  port.native = { attachFile, attachClipboardImage };
  composerHost!.upload!(new File([new Uint8Array([1])], 'on-disk.mov'));
  await vi.waitFor(() => expect(attachFile).toHaveBeenCalledTimes(1));
  // CS-08: fixed delay kept — "a file attached by its path is not also read" is a no-event window; the positive marker is the next upload being sent (waitFor below).
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(port.sent).toHaveLength(0);
  composerHost!.upload!(new File([new Uint8Array([0, 1, 2, 254, 255])], 'Pasted image.png', { type: 'image/png' }));
  await vi.waitFor(() => expect(port.sent).toHaveLength(1));
  expect(port.sent[0].action).toMatchObject({ type: 'addFileData', name: 'Pasted image.png', base64: 'AAEC/v8=' });
  expect(attachClipboardImage).not.toHaveBeenCalled();
  reply(port.sent[0]);
});

it.each([true, false])('routes a large pathless Retina PNG through native attachment (bridge available: %s)', async (native) => {
  const bytes = new Uint8Array(256 * 1024 + 1).fill(251);
  const file = new File([bytes], 'CleanShot @2x.png', { type: 'image/png' });
  // jsdom's File predates Blob.arrayBuffer.
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
  const attachClipboardImage = vi.fn(async () => {});
  if (native) port.native = { attachFile: async () => false, attachClipboardImage };
  composerHost!.upload!(file);
  if (native) {
    await vi.waitFor(() => expect(attachClipboardImage).toHaveBeenCalledExactlyOnceWith(file.name, bytes.buffer, 'A'));
    await vi.waitFor(() => expect(document.querySelector('.composer-upload-status')?.textContent).toBe(''));
    expect(port.sent).toHaveLength(0);
    expect(document.querySelector('.composer')?.textContent).not.toContain('too large to send');
  } else {
    await vi.waitFor(() => expect(port.sent).toHaveLength(1));
    expect(port.sent[0].action.type).toBe('addFileData');
    expect(atob(port.sent[0].action.base64).length).toBe(bytes.length);
    reply(port.sent[0]);
    await vi.waitFor(() => expect(document.querySelector('.composer-upload-status')?.textContent).toBe(''));
  }
});

it('shows a native write failure without retrying over the framed data transport', async () => {
  port.native = {
    attachFile: async () => false,
    attachClipboardImage: async () => { throw new Error('Could not attach the clipboard image.'); },
  };
  const bytes = new Uint8Array(256 * 1024 + 1);
  const file = new File([bytes], 'CleanShot @2x.png', { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
  composerHost!.upload!(file);
  const status = document.querySelector('.composer')!;
  await vi.waitFor(() => expect(status.textContent).toContain('Could not attach the clipboard image.'));
  expect(port.sent).toHaveLength(0);
  // A write that failed once can pass on a second try.
  expect(Array.from(status.querySelectorAll('button'), button => button.textContent)).toContain('Retry');
  const remove = Array.from(status.querySelectorAll('button')).find(button => button.textContent === 'Remove');
  expect(remove).toBeDefined();
  remove!.click();
  expect(status.textContent).toBe('');
});

it('routes a large pathless non-image file through the same staged file, under a name it accepts', async () => {
  const bytes = new Uint8Array(256 * 1024 + 1).fill(7);
  const file = new File([bytes], '.run: 1?.log', { type: 'text/plain' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
  const attachClipboardImage = vi.fn(async () => {});
  port.native = { attachFile: async () => false, attachClipboardImage };
  composerHost!.upload!(file);
  await vi.waitFor(() => expect(attachClipboardImage).toHaveBeenCalledExactlyOnceWith('run_ 1_.log', bytes.buffer, 'A'));
  expect(ClipboardImageName.safeParse(stagedName('.run: 1?.log')).success).toBe(true);
  expect(ClipboardImageName.safeParse(stagedName('圖'.repeat(300) + '.png')).success).toBe(true);
  expect(stagedName('圖'.repeat(300) + '.png').endsWith('.png')).toBe(true);
  await vi.waitFor(() => expect(document.querySelector('.composer-upload-status')?.textContent).toBe(''));
  expect(port.sent).toHaveLength(0);
});

it('offers no Retry for a file too large to send: it names the limit and the + button, and keeps Remove', async () => {
  composerHost!.upload!(new File([new Uint8Array([1])], 'big.bin'));
  await vi.waitFor(() => expect(port.sent).toHaveLength(1));
  reply(port.sent[0], false, 'Not sent: too large to send.');
  const status = document.querySelector('.composer-upload-status')!;
  await vi.waitFor(() => expect(status.textContent).toContain('limit about 190 KB). Use the + button'));
  const buttons = Array.from(status.querySelectorAll('button'));
  expect(buttons.map(button => button.textContent)).toEqual(['Remove']);
  buttons[0]!.click();
  expect(status.textContent).toBe('');
});

it('never sends a too-large file again, even when retry() is called for it', async () => {
  const upload = vi.fn(async () => { throw new Error('Not sent: too large to send.'); });
  const queue = new UploadQueue(upload, () => {});
  queue.add('A', new File([new Uint8Array([1])], 'big.bin'));
  await vi.waitFor(() => expect(queue.items[0]!.state).toBe('failed'));
  queue.retry(queue.items[0]!);
  // retry() marks the item queued before it returns, so this is the whole observation.
  expect(queue.items[0]).toMatchObject({ state: 'failed', error: 'Not sent: too large to send.' });
});
