CREATE TABLE engine_usage (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  engine TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, engine)
);
