-- Owner decision 2026-12-06: projects default to workspace-write, and existing 'ask' rows move with it.
-- New rows get the default from the Drizzle schema, which every projects insert goes through.
-- Plugin- and Surface-scoped workers stay locked to 'ask' in workers/manager.ts regardless of this column.
UPDATE projects SET permission_mode = 'workspace-write' WHERE permission_mode = 'ask';
