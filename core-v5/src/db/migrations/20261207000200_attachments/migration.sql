CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY NOT NULL,
  bytes BLOB NOT NULL
);
--> statement-breakpoint
CREATE TABLE attachments (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE message_attachments (
  message_id INTEGER NOT NULL REFERENCES messages(id),
  position INTEGER NOT NULL,
  attachment_id TEXT NOT NULL REFERENCES attachments(id),
  PRIMARY KEY (message_id, position)
);
