-- Hashes, numbers and times only. No column may hold report text, a token, an
-- IP address or an installation ID. Times are Unix seconds.

CREATE TABLE reports (
  report_id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE,
  installation_hash TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  -- Set from the start for a comment: that is where a lost one is looked for.
  issue_number INTEGER,
  comment_id INTEGER,
  is_comment INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'published')),
  issue_state TEXT NOT NULL DEFAULT 'open' CHECK (issue_state IN ('open', 'closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  closed_at INTEGER,
  removed_at INTEGER
);
CREATE INDEX reports_issue ON reports (issue_number);

-- comment_id is null for a block that comes from the label on an issue.
CREATE TABLE blocks (
  installation_hash TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  comment_id INTEGER,
  created_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX blocks_installation ON blocks (installation_hash);
CREATE UNIQUE INDEX blocks_issue ON blocks (issue_number) WHERE comment_id IS NULL;
CREATE UNIQUE INDEX blocks_comment ON blocks (comment_id) WHERE comment_id IS NOT NULL;

CREATE TABLE rate_counts (
  bucket TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (bucket, key_hash)
);
