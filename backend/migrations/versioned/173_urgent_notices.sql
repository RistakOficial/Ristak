CREATE TABLE IF NOT EXISTS urgent_notice_snoozes (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notice_id TEXT NOT NULL,
  resume_at TIMESTAMP NOT NULL,
  PRIMARY KEY (user_id, notice_id)
);

CREATE TABLE IF NOT EXISTS conversational_ai_provider_verifications (
  provider_id TEXT PRIMARY KEY,
  credential_hash TEXT NOT NULL,
  verified_at TIMESTAMP NOT NULL
);
