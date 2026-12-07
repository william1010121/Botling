ALTER TABLE projects ADD COLUMN parent_id TEXT REFERENCES projects(id);
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN sub_bot_kind TEXT CHECK (sub_bot_kind IN ('chat', 'discussion', 'workflow'));
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1));
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN coordinator_engine TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN sub_bot_request TEXT;
--> statement-breakpoint
CREATE INDEX projects_parent ON projects(parent_id);
--> statement-breakpoint
ALTER TABLE workers ADD COLUMN owner_project_id TEXT REFERENCES projects(id);
--> statement-breakpoint
CREATE INDEX workers_owner ON workers(owner_project_id);
