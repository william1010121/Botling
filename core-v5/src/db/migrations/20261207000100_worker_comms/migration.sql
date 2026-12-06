CREATE TABLE worker_messages (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  worker_id TEXT NOT NULL REFERENCES workers(id),
  kind TEXT NOT NULL CHECK (kind IN ('steer', 'report', 'question')),
  text TEXT NOT NULL,
  files TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
--> statement-breakpoint
CREATE INDEX worker_messages_inbox ON worker_messages (project_id, worker_id, kind, delivered_at);
