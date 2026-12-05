ALTER TABLE messages ADD COLUMN source TEXT CHECK (source = 'routine');
--> statement-breakpoint
CREATE TABLE routines (
  project_id TEXT NOT NULL REFERENCES projects(id),
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  source_id TEXT,
  control_version INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK (kind IN ('once', 'recurring', 'watch')),
  task TEXT NOT NULL,
  at INTEGER,
  cron TEXT,
  timezone TEXT NOT NULL,
  command TEXT,
  cooldown_ms INTEGER,
  status TEXT NOT NULL CHECK (status IN (
    'active', 'paused', 'cancelled', 'pending_delivery', 'fired', 'delivery_uncertain'
  )),
  created_at INTEGER NOT NULL,
  baseline INTEGER NOT NULL,
  last_due INTEGER,
  last_wake INTEGER,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, request_id),
  CHECK ((kind = 'once' AND at IS NOT NULL AND cron IS NULL)
    OR (kind != 'once' AND at IS NULL AND cron IS NOT NULL)),
  CHECK ((kind = 'watch' AND command IS NOT NULL AND cooldown_ms > 0)
    OR (kind != 'watch' AND command IS NULL AND cooldown_ms IS NULL))
);
--> statement-breakpoint
CREATE INDEX routines_active ON routines(kind, at) WHERE status = 'active';
--> statement-breakpoint
CREATE TABLE routine_occurrences (
  project_id TEXT NOT NULL,
  routine_id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'pending', 'queued', 'quiet', 'delivery_uncertain')),
  outcome TEXT,
  reason TEXT,
  message_id INTEGER UNIQUE REFERENCES messages(id),
  PRIMARY KEY (project_id, routine_id, due_at),
  FOREIGN KEY (project_id, routine_id) REFERENCES routines(project_id, id)
);
--> statement-breakpoint
CREATE INDEX routine_occurrences_pending ON routine_occurrences(due_at) WHERE state = 'pending';
