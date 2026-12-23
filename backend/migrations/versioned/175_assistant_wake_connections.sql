-- Cada conexión OAuth autoriza por separado el aviso sin contenido.
CREATE TABLE IF NOT EXISTS assistant_wake_connections (
  connection_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL UNIQUE REFERENCES oauth_grants(grant_id) ON DELETE CASCADE,
  grant_version INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL UNIQUE,
  verification_method TEXT NOT NULL CHECK (verification_method IN ('direct', 'challenge')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS assistant_wake_challenges (
  challenge_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(grant_id) ON DELETE CASCADE,
  grant_version INTEGER NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS assistant_wake_challenges_rate_idx ON assistant_wake_challenges(created_at);
CREATE INDEX IF NOT EXISTS assistant_wake_challenges_grant_idx ON assistant_wake_challenges(grant_id, created_at);
