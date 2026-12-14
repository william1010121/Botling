/** The chat page's words in English, area `storage` (see `../en.ts`). */

import type { Word } from "../en";

export const storage = {
  // The Storage tab (desktop StorageTab.tsx)
  "storage.tab": "Storage",
  // The Resource dispatch tab (desktop DispatchTab.tsx), right of Storage
  "dispatch.tab": "Resource dispatch",
  "storage.search": "Search file names…",
  "storage.add": "Add files",
  "storage.sortLabel": "Sort",
  "storage.sort.date": "Newest",
  "storage.sort.name": "Name",
  "storage.sort.size": "Size",
  "storage.sort.type": "Type",
  "storage.filter.all": "All",
  "storage.filter.bot": "Made by {name}",
  "storage.filter.added": "Added by you",
  "storage.filter.image": "Images",
  "storage.filter.pdf": "PDF",
  "storage.filter.doc": "Documents",
  "storage.col.name": "Name",
  "storage.col.source": "From",
  "storage.col.size": "Size",
  "storage.col.date": "Date",
  "storage.fromYou": "You",
  "storage.missing": "Moved or deleted",
  "storage.empty": "No files yet. {name}'s reports, PDFs and pictures show here by themselves; drag files in from Finder or the chat.",
  "storage.noMatch": "No file matches.",
  "storage.hint": "Drop files here from Finder or the chat to add them (kept where they are) · {n} files, {size}",
  "storage.dragHint": "Hold a row and drag it onto a web page's upload field in the Browser",
  "storage.open": "Preview",
  "storage.reveal": "Show in Finder",
  "storage.copyPath": "Copy path",
  "storage.remove": "Remove from Storage",
  "storage.removeNote": "The original file stays where it is.",
  "storage.ownNote": "{name}'s own file: it stays (delete it in Finder if you must).",
  "storage.more": "More",
  "storage.dropHere": "Drop to add to Storage",
} as const satisfies Record<string, Word>;
