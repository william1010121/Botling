CREATE TABLE html_renders (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'thread')),
  target TEXT NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);
--> statement-breakpoint
CREATE INDEX html_renders_target ON html_renders(project_id, kind, target);
