CREATE TABLE frame_refs (
  project_id TEXT NOT NULL REFERENCES projects(id),
  id TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('chatCards', 'pinItems')),
  plugin_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  contribution TEXT NOT NULL,
  message_id INTEGER REFERENCES messages(id),
  fallback TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  CHECK ((slot = 'chatCards') = (message_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX frame_refs_by_project_message ON frame_refs(project_id, message_id);
