ALTER TABLE projects ADD COLUMN role TEXT NOT NULL DEFAULT 'project'
  CHECK (role IN ('main', 'maintainer', 'project'));
