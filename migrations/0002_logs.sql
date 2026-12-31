-- Debug logs, sealed on the reporter's device for the maintainers' keys. The
-- relay holds no key and cannot read them. A log goes with its report's record.
CREATE TABLE logs (
  report_id TEXT PRIMARY KEY REFERENCES reports (report_id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  -- Length of body.
  size INTEGER NOT NULL,
  body TEXT NOT NULL
);
-- Adding up the sizes reads this alone, not the bodies.
CREATE INDEX logs_age ON logs (created_at, size, report_id);
