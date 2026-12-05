ALTER TABLE workers ADD COLUMN engine TEXT NOT NULL DEFAULT 'mock' CHECK (engine IN ('claude', 'codex', 'agy', 'mock'));
--> statement-breakpoint
ALTER TABLE workers ADD COLUMN exit_pending INTEGER NOT NULL DEFAULT 0 CHECK (exit_pending IN (0, 1));
--> statement-breakpoint
CREATE TABLE worker_checkpoints (
  worker_id TEXT NOT NULL REFERENCES workers(id),
  request_id TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (worker_id, request_id)
);
