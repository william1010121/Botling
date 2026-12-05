CREATE TABLE coordinator_turns (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  engine TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'interrupted', 'failed')),
  session_id TEXT,
  exit_pending INTEGER NOT NULL DEFAULT 0 CHECK (exit_pending IN (0, 1)),
  reply_id INTEGER UNIQUE REFERENCES messages(id)
);
--> statement-breakpoint
CREATE INDEX coordinator_by_project ON coordinator_turns(project_id, message_id);
--> statement-breakpoint
CREATE INDEX coordinator_queued ON coordinator_turns(message_id) WHERE status = 'queued';
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN engine_owned INTEGER NOT NULL DEFAULT 0;
