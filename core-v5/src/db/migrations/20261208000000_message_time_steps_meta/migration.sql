-- Rows written before this migration have no time; readers show created_at as null.
ALTER TABLE messages ADD COLUMN created_at INTEGER;
--> statement-breakpoint
ALTER TABLE coordinator_turns ADD COLUMN steps TEXT;
--> statement-breakpoint
-- One JSON value per message and key; key names are checked at the HTTP boundary, so new keys need no migration.
CREATE TABLE message_meta (
  message_id INTEGER NOT NULL REFERENCES messages(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (message_id, key)
);
