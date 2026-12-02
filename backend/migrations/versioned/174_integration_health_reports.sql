CREATE TABLE IF NOT EXISTS integration_health_reports (
  source_key TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK (provider IN ('whatsapp', 'facebook', 'chatgpt')),
  state TEXT NOT NULL CHECK (state IN ('disconnected', 'connected')),
  occurred_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
  next_attempt_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS integration_health_reports_pending_idx
  ON integration_health_reports (next_attempt_at, source_key)
  WHERE pending = 1;
