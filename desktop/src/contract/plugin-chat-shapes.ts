/** The entry that references a content item, plus its owner and content hash. */
export interface LineContentRef {
  owner: string;
  id: string;
  entry: { stream: string; seq: number };
}

/** A decoration a plugin sends to draw alongside a chat message. */
export interface MessageDecoration {
  key: string;
  /** Group these lines behind the decoration and draw it before the first. */
  fold?: string[];
  /** Draw after this line without folding. */
  after?: string;
  /** Draw under this line's words in its own column. */
  under?: string;
  /** Accepted for compatibility with plugins that referenced task cards. */
  tasks?: string[];
  data?: unknown;
}
