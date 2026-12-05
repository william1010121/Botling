CREATE TABLE surface_entities (
  project_id TEXT NOT NULL REFERENCES projects(id), surface_id TEXT NOT NULL, id TEXT NOT NULL,
  version INTEGER NOT NULL, data TEXT NOT NULL, refs TEXT NOT NULL,
  PRIMARY KEY (project_id, surface_id, id)
);
--> statement-breakpoint
CREATE TABLE surface_jobs (
  worker_id TEXT PRIMARY KEY NOT NULL REFERENCES plugin_workers(worker_id),
  project_id TEXT NOT NULL REFERENCES projects(id), surface_id TEXT NOT NULL, entity_id TEXT,
  schema_version INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX surface_job_thread ON surface_jobs(project_id, surface_id);
--> statement-breakpoint
CREATE TABLE surface_receipts (
  project_id TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL,
  operation TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (project_id, actor, operation, request_id)
);
--> statement-breakpoint
CREATE TABLE surface_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  producer TEXT NOT NULL, source_id TEXT NOT NULL, surface_id TEXT NOT NULL, entity_id TEXT,
  kind TEXT NOT NULL, priority INTEGER NOT NULL, recorded_at INTEGER NOT NULL, payload TEXT NOT NULL,
  UNIQUE (project_id, producer, source_id)
);
--> statement-breakpoint
CREATE TABLE surface_event_cursors (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id), seq INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX surface_event_page ON surface_events(project_id, seq);
--> statement-breakpoint
CREATE INDEX surface_event_subject ON surface_events(project_id, surface_id, entity_id, kind, seq);
--> statement-breakpoint
CREATE TABLE surface_deliveries (
  project_id TEXT NOT NULL REFERENCES projects(id), key TEXT NOT NULL,
  seq INTEGER NOT NULL, delivery_id TEXT NOT NULL, delivered_at INTEGER NOT NULL,
  count INTEGER NOT NULL, rank INTEGER NOT NULL,
  PRIMARY KEY (project_id, key)
);
--> statement-breakpoint
CREATE INDEX surface_delivery_page ON surface_deliveries(project_id, seq);
--> statement-breakpoint
CREATE TABLE surface_decisions (
  id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
  surface_id TEXT NOT NULL, entity_id TEXT NOT NULL, gate TEXT NOT NULL, version INTEGER NOT NULL,
  requested_at INTEGER NOT NULL, due_at INTEGER, status TEXT NOT NULL, evidence TEXT NOT NULL,
  options TEXT NOT NULL, actor TEXT, outcome TEXT, previous_id TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_pending_surface_decision
  ON surface_decisions(project_id, surface_id, entity_id, gate) WHERE status = 'pending';
--> statement-breakpoint
CREATE INDEX surface_decision_due ON surface_decisions(status, due_at);
--> statement-breakpoint
CREATE TABLE surface_observations (
  project_id TEXT NOT NULL REFERENCES projects(id), surface_id TEXT NOT NULL, entity_id TEXT NOT NULL,
  key TEXT NOT NULL, producer TEXT NOT NULL, source_seq INTEGER NOT NULL, observed_at INTEGER NOT NULL,
  payload TEXT NOT NULL, PRIMARY KEY (project_id, surface_id, entity_id, key, producer)
);
