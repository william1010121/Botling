CREATE TABLE rehearsal_projects (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  legacy_id TEXT NOT NULL UNIQUE,
  archived TEXT NOT NULL,
  waiting_count INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE rehearsal_messages (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  legacy_id TEXT NOT NULL,
  source_order INTEGER NOT NULL,
  archived TEXT NOT NULL,
  UNIQUE (project_id, legacy_id)
);
--> statement-breakpoint
CREATE TABLE rehearsal_blobs (
  sha256 TEXT PRIMARY KEY,
  bytes BLOB NOT NULL
);
--> statement-breakpoint
CREATE TABLE rehearsal_attachments (
  project_id TEXT NOT NULL REFERENCES projects(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  id INTEGER NOT NULL,
  name TEXT NOT NULL,
  sha256 TEXT REFERENCES rehearsal_blobs(sha256),
  PRIMARY KEY (project_id, message_id, id)
);
