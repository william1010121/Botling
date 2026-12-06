ALTER TABLE projects ADD COLUMN cwd TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'ask'
  CHECK (permission_mode IN ('ask', 'workspace-write', 'full'));
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN default_worker_engine TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN default_worker_model TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN default_worker_effort TEXT;
--> statement-breakpoint
ALTER TABLE coordinator_turns ADD COLUMN session_cwd TEXT;
--> statement-breakpoint
ALTER TABLE coordinator_turns ADD COLUMN session_permission_mode TEXT;
--> statement-breakpoint
ALTER TABLE workers ADD COLUMN requested_choice TEXT;
