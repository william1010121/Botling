// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { Composer } from '../../../Web/src/composer';
import { HISTORY_LIMIT, typedHistory } from '../../../Web/src/composer-history';
import { setComposerHost } from '../../../Web/src/composer-host';
import type { ChatState, MessageView } from '../../../Web/src/types';

let composer: Composer;
// jsdom lays nothing out: CodeMirror's measuring (a frame later, or a caret moved a row) gets empty rects instead of a throw.
Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
afterEach(() => {
  // A draft still waiting to be saved is saved now (leaving the box does that), not by a timer after the page is gone.
  composer?.view.contentDOM.dispatchEvent(new FocusEvent('blur'));
  composer?.view.destroy(); document.body.innerHTML = ''; setComposerHost(null);
});

let ids = 0;
const line = (text: string, extra: Partial<MessageView> = {}) => ({ id: `m${++ids}`, role: 'user', text, ...extra } as MessageView);
const state = (botID: string, messages: MessageView[], extra: Partial<ChatState> = {}) =>
  ({ botID, botName: botID, placeholder: 'Message', pendingFiles: [], replyingTo: null, components: {}, messages, ...extra } as unknown as ChatState);
const press = (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  composer.view.contentDOM.dispatchEvent(event);
  return event;
};
const caret = (at: number) => composer.view.dispatch({ selection: { anchor: at } });
const head = () => composer.view.state.selection.main.head;
function setup(messages: MessageView[], extra: Partial<ChatState> = {}) {
  composer = new Composer(document.body);
  composer.update(state('A', messages, extra));
}

it('reads the user\'s own lines newest first: no plugin, bot, notice or empty line, a subagent\'s bot lines skipped, repeats once', () => {
  const messages = [
    line('first'), line('reply', { role: 'bot' }), line('again'), line('again'), line('from a plugin', { via: 'Pin' }),
    line('note', { role: 'notice' }), line('relay', { role: 'relay' }), line('   '), line('last  '),
  ];
  expect(typedHistory(messages, false)).toEqual(['last', 'again', 'first']);
  // In a subagent's view a user line with a speaker is its bot's message, not the user's.
  expect(typedHistory([line('mine'), line('task', { speaker: 'Main' })], true)).toEqual(['mine']);
  expect(typedHistory([line('mine'), line('task', { speaker: 'Main' })], false)).toEqual(['task', 'mine']);
  // Lines sent from this page read as typed.
  expect(typedHistory([line('@p-1 hello')], false, new Map([['@p-1 hello', 'hello']]))).toEqual(['hello']);
  const many = Array.from({ length: HISTORY_LIMIT + 20 }, (_, index) => line(`m ${index}`));
  const capped = typedHistory(many, false);
  expect(capped).toHaveLength(HISTORY_LIMIT);
  expect(capped[0]).toBe(`m ${HISTORY_LIMIT + 19}`);
});

it('Up on the first line goes back, again further; Down goes forward and past the newest puts the draft back', () => {
  setup([line('one'), line('answer', { role: 'bot' }), line('two'), line('three')]);
  composer.setText('half typed'); caret(4);
  expect(press('ArrowUp').defaultPrevented).toBe(true);
  expect(composer.text).toBe('three'); expect(head()).toBe(5);
  press('ArrowUp'); expect(composer.text).toBe('two');
  press('ArrowUp'); expect(composer.text).toBe('one');
  // At the oldest: nothing further, the box keeps it.
  press('ArrowUp'); expect(composer.text).toBe('one');
  press('ArrowDown'); expect(composer.text).toBe('two');
  press('ArrowDown'); expect(composer.text).toBe('three');
  press('ArrowDown'); expect(composer.text).toBe('half typed'); expect(head()).toBe(4);
  // Not browsing: Down is the editor's own.
  press('ArrowDown'); expect(composer.text).toBe('half typed');
});

it('inside a multi-line text the arrows move the caret; only the first line\'s Up and the last line\'s Down browse', () => {
  setup([line('older'), line('multi\nline\nmessage')]);
  composer.setText('a\nb'); caret(3);
  press('ArrowUp'); expect(composer.text).toBe('a\nb');
  caret(0); press('ArrowUp'); expect(composer.text).toBe('multi\nline\nmessage');
  expect(head()).toBe('multi\nline\nmessage'.length);
  // The caret is on the last line: Up moves within the text first.
  press('ArrowUp'); expect(composer.text).toBe('multi\nline\nmessage');
  caret(2); press('ArrowDown'); expect(composer.text).toBe('multi\nline\nmessage');
  caret(1); press('ArrowUp'); expect(composer.text).toBe('older');
  press('ArrowDown'); expect(composer.text).toBe('multi\nline\nmessage');
  caret(composer.text.length); press('ArrowDown'); expect(composer.text).toBe('a\nb');
});

it('leaves the keys alone with a modifier, a selection, or while an input method composes', () => {
  setup([line('one')]);
  for (const init of [{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }] as KeyboardEventInit[]) {
    press('ArrowUp', init);
    expect(composer.text, JSON.stringify(init)).toBe('');
  }
  composer.setText('abc'); composer.view.dispatch({ selection: { anchor: 0, head: 2 } });
  press('ArrowUp'); expect(composer.text).toBe('abc');
});

it('the @ list takes Up and Down while it is open', () => {
  setup([line('one')], { mentions: ['Claude', 'Clara'], allMentions: ['Claude', 'Clara'] });
  composer.setText('@Cl'); caret(3);
  const list = document.querySelector<HTMLElement>('.mention-list')!;
  expect(list.hidden).toBe(false);
  press('ArrowDown'); press('ArrowUp');
  expect(composer.text).toBe('@Cl');
  expect(list.querySelector('.active')?.textContent).toBe('@Claude');
  // Closed with Escape: Up browses again.
  press('Escape'); press('ArrowUp'); expect(composer.text).toBe('one');
});

it('a recalled half-typed @name does not open the list, so the next Up goes on', () => {
  setup([line('older'), line('ask @Cl')], { mentions: ['Claude'], allMentions: ['Claude'] });
  press('ArrowUp'); expect(composer.text).toBe('ask @Cl');
  expect(document.querySelector<HTMLElement>('.mention-list')!.hidden).toBe(true);
  press('ArrowUp'); expect(composer.text).toBe('older');
});

it('each chat has its own messages, and leaving a chat on an untouched recall keeps its draft', () => {
  setup([line('a one'), line('a two')]);
  composer.setText('a draft');
  press('ArrowUp'); expect(composer.text).toBe('a two');
  composer.update(state('B', [line('b one')]));
  expect(composer.text).toBe('');
  press('ArrowUp'); expect(composer.text).toBe('b one');
  press('ArrowDown'); expect(composer.text).toBe('');
  composer.update(state('A', [line('a one'), line('a two')]));
  expect(composer.text).toBe('a draft');
  press('ArrowUp'); expect(composer.text).toBe('a two');
});

it('leaving a chat on an edited recall keeps the edit as its draft, and the draft from before Up is one Down away back there', () => {
  setup([line('a one'), line('a two')]);
  composer.setText('a draft');
  press('ArrowUp'); expect(composer.text).toBe('a two');
  composer.view.dispatch({ changes: { from: 5, insert: ' edited' }, selection: { anchor: 12 } });
  composer.update(state('B', [line('b one')]));
  expect(composer.text).toBe('');
  // Chat B's own browse is separate.
  press('ArrowUp'); expect(composer.text).toBe('b one');
  press('ArrowDown'); expect(composer.text).toBe('');
  // A quote into A's kept draft meanwhile is part of what comes back.
  composer.quote('A', 'quoted', false);
  composer.update(state('A', [line('a one'), line('a two')]));
  expect(composer.text).toBe('a two edited\n\nquoted\n\n');
  caret(composer.text.length);
  press('ArrowDown'); expect(composer.text).toBe('a draft');
  // The browse is over: Up starts a new one, without the edit.
  press('ArrowUp'); expect(composer.text).toBe('a two');
});

it('a recalled message that fails to send keeps the browse: Down still brings back the draft', async () => {
  const send = vi.fn(async (_action: { text: string }) => { throw new Error('offline'); });
  setComposerHost({ send });
  setup([line('one')]);
  composer.setText('draft');
  press('ArrowUp'); expect(composer.text).toBe('one');
  composer.submit();
  await vi.waitFor(() => expect(document.body.textContent).toContain('Not sent: offline'));
  expect(composer.text).toBe('one');
  press('ArrowDown'); expect(composer.text).toBe('draft');
});

it('an edit over a recalled message lasts for the browse only and is what gets sent', async () => {
  const send = vi.fn(async (_action: { text: string }) => {});
  setComposerHost({ send });
  setup([line('one'), line('two')]);
  composer.setText('draft');
  press('ArrowUp'); expect(composer.text).toBe('two');
  composer.view.dispatch({ changes: { from: 3, insert: ' edited' } });
  press('ArrowUp'); expect(composer.text).toBe('one');
  press('ArrowDown'); expect(composer.text).toBe('two edited');
  press('ArrowDown'); expect(composer.text).toBe('draft');
  // A new browse: the message itself is unchanged.
  press('ArrowUp'); expect(composer.text).toBe('two');
  composer.view.dispatch({ changes: { from: 3, insert: '!' } });
  composer.submit();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![0]).toMatchObject({ text: 'two!' });
  // Accepted: the draft set aside by Up comes back, and the browse is over.
  await vi.waitFor(() => expect(composer.text).toBe('draft'));
  // Up starts a new browse at the newest (an old one would go on to 'one').
  press('ArrowUp'); expect(composer.text).toBe('two');
});

it('a line sent with a chip\'s prefix comes back as the user typed it', async () => {
  const send = vi.fn(async (_action: { text: string }) => {});
  setComposerHost({ send });
  setup([]);
  composer.addChip({ standing: true, prefix: () => '@p-0001 ', serialize: () => '', render: () => document.createElement('span') });
  composer.setText('hello card');
  composer.submit();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![0]).toMatchObject({ text: '@p-0001 hello card' });
  await vi.waitFor(() => expect(composer.text).toBe(''));
  composer.update(state('A', [line('@p-0001 hello card'), line('reply', { role: 'bot' })]));
  press('ArrowUp'); expect(composer.text).toBe('hello card');
});

it('keeps the half-typed words, not the recalled message, as the draft while Up shows it untouched', () => {
  setup([line('one'), line('two')]);
  const drafts = () => composer.draftToKeep().text;
  composer.setText('half typed'); caret(4);
  press('ArrowUp'); expect(composer.text).toBe('two');
  expect(composer.draftToKeep()).toEqual({ text: 'half typed', cursor: 4 });
  // Leaving the box saves at once: what a restart would bring back.
  composer.view.contentDOM.dispatchEvent(new FocusEvent('blur'));
  expect(composer['drafts'].get('A')).toEqual({ text: 'half typed', cursor: 4 });
  // Edited, the recall is the draft.
  composer.view.dispatch({ changes: { from: 3, insert: '!' } });
  expect(drafts()).toBe('two!');
});
