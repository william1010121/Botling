CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE workers (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'interrupted', 'failed')),
  session_id TEXT,
  UNIQUE (project_id, request_id)
);
--> statement-breakpoint
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'worker')),
  text TEXT NOT NULL,
  worker_id TEXT UNIQUE REFERENCES workers(id)
);
--> statement-breakpoint
CREATE INDEX messages_by_project ON messages(project_id, id);
--> statement-breakpoint
CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('reply', 'approve')),
  prompt TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  response TEXT,
  resolved_by TEXT
);
--> statement-breakpoint
CREATE INDEX approvals_by_project ON approvals(project_id) WHERE response IS NULL;
--> statement-breakpoint
CREATE TABLE idempotency_keys (
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_id TEXT NOT NULL,
  message_id INTEGER NOT NULL REFERENCES messages(id),
  PRIMARY KEY (project_id, actor, operation, request_id)
);
