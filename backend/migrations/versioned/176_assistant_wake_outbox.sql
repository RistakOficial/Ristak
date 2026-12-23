-- Sólo identificadores derivados de eventos; nunca guarda contenido, contacto,
-- teléfono ni nombre. El vínculo se elimina al desconectar la integración.
CREATE TABLE IF NOT EXISTS assistant_wake_outbox (
  connection_id TEXT NOT NULL REFERENCES assistant_wake_connections(connection_id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,
  batch_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT,
  outcome TEXT CHECK (outcome IN ('accepted', 'exhausted', 'expired')),
  PRIMARY KEY (connection_id, event_key)
);

CREATE INDEX IF NOT EXISTS assistant_wake_outbox_pending_idx
  ON assistant_wake_outbox(connection_id, next_attempt_at, created_at)
  WHERE finished_at IS NULL;

CREATE INDEX IF NOT EXISTS assistant_wake_outbox_retention_idx
  ON assistant_wake_outbox(created_at);

CREATE INDEX IF NOT EXISTS assistant_wake_due_idx ON assistant_wake_outbox(next_attempt_at) WHERE finished_at IS NULL;
