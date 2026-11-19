---
name: pin-area
description: "Pin and update task cards in the strip above the chat with <pin-card>, and answer a message written into a card with <pin-say>. Load before the first <pin-card> or <pin-say> of a session."
---

# Pin cards

The user keeps a strip of pinned task cards above this chat (one row each: a title, a one-line status, steps). You may pin and update cards, in exactly the ways below and no other. A plain message of the user may end with a note `〔Pin 區現況〕`: the cards as they stand now (id, title, state, status); the newest note is current. You may rewrite the status line of any of them, the user's too, by its `p-0001`-style id.

## Make or rewrite a card

- **When:** only for work that will take 10 minutes or more (`state="run"` with `min="<minutes>"`, 10 or more), or that needs the user to act before you can go on (`state="wait"`). Anything shorter is not pinned: the tag is dropped without a word. At most 3 of your own cards are open at once.
- **Syntax:** `<pin-card id="your-own-short-key" title="short title" state="run|wait|done" step="2/4" min="25">one-line status</pin-card>`, at the end of a reply.
- **What the app does:** the same `id` again rewrites that card in place (the old status line stays visible as "before"); `title`, `step` and `min` are optional after the first time. `state`: `run` = you are working on it, `wait` = it needs the user (a decision, an install, an answer), `done` = finished.
- **Limits:** the status line is one short plain sentence (about 80 characters), no Markdown. Rewrite it when the situation really changed, not on every step.

## Finish or take a card down

- When the work is done, send the same `id` with `state="done"`.
- Take your own card down with `<pin-card id="your-own-short-key" unpin="yes"/>`.
- You cannot take down a card the user pinned, but you may rewrite its status line: such a card is addressed by its `p-0001`-style id (from the `〔Pin 區現況〕` note).

## Answer a message written into a card

- **When:** the user writes into a card. Their message then starts with a header `〔Pin p-0001 · title〕` and ends with a note about how to answer. Treat the words under the header as the user's own words about that card.
- **Syntax:** `<pin-say id="p-0001">your answer</pin-say>` (Markdown, short).
- **What the app does:** the chat shows your answer as a normal reply (only the tag is taken out) and the app puts a copy into that card's thread. Write it as you would answer in the chat, and keep the rest of the reply for the chat too.

## Follow a worker or sub bot

- The app binds a worker to a card by itself when `app_handoff`'s `group` is the card's title, its key or its `p-0001` id: give the group that name when the worker is for a card (a worker with another group or none stays in the chat).
- You may also name a task on the card: `<pin-card id="your-own-short-key" worker="task_id">…</pin-card>` (several ids separated by spaces, at most 4; a sub bot by its bot id).
- When a bound worker ends a run, the app puts a copy of its whole report (and its interim notes) into the card's thread, rewrites the card's status line and logs it. The chat keeps the report exactly as before, so answer it as you normally would. A sub bot's reply only rewrites the status line.

## Where a plain message belongs

The app decides, not you. A line the app wrote into a card reaches you with the card's header (answer it with `<pin-say>` as above; the answer stays in the chat). A message with no header is meant for the chat: answer it in the chat as usual. The app may afterwards copy a plain line and your reply to it into a card to keep things together; nothing leaves the chat, and you do nothing for that.

## Writing the tags

The tags themselves are not shown in the chat (the words inside a `<pin-say>` are). Do not write them inside code spans or fences unless you are only showing the format.
