CREATE TABLE plugin_grants (
  project_id TEXT NOT NULL REFERENCES projects(id),
  plugin_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  epoch TEXT NOT NULL,
  capabilities TEXT NOT NULL,
  worker_scopes TEXT NOT NULL,
  PRIMARY KEY (project_id, plugin_id)
);
--> statement-breakpoint
CREATE TABLE plugin_records (
  project_id TEXT NOT NULL REFERENCES projects(id),
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  value TEXT NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
  PRIMARY KEY (project_id, plugin_id, key)
);
--> statement-breakpoint
CREATE TABLE plugin_tabs (
  project_id TEXT NOT NULL REFERENCES projects(id),
  plugin_id TEXT NOT NULL,
  contribution TEXT NOT NULL,
  revision TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, plugin_id, contribution)
);
--> statement-breakpoint
ALTER TABLE frame_refs ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);
--> statement-breakpoint
ALTER TABLE frame_refs ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1));
--> statement-breakpoint
CREATE TABLE plugin_workers (
  worker_id TEXT PRIMARY KEY NOT NULL REFERENCES workers(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  plugin_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  epoch TEXT NOT NULL,
  execution_scope TEXT NOT NULL,
  report TEXT,
  request_id TEXT NOT NULL,
  UNIQUE (project_id, plugin_id, execution_scope, request_id)
);
--> statement-breakpoint
CREATE INDEX plugin_workers_by_scope ON plugin_workers(project_id, plugin_id, execution_scope, worker_id);
--> statement-breakpoint
CREATE TABLE slash_receipts (
  project_id TEXT NOT NULL REFERENCES projects(id),
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  text TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (project_id, actor, request_id)
);
