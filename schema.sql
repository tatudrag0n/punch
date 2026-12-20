-- Webパンチングマシーン ランキング（既存D1に punch_ 接頭辞で相乗り）
CREATE TABLE IF NOT EXISTS punch_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname TEXT NOT NULL,
  score INTEGER NOT NULL,
  rank TEXT NOT NULL,
  peak_rate REAL NOT NULL,
  peak_speed REAL NOT NULL,
  reaction_ms INTEGER NOT NULL,
  ratio REAL NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_punch_scores_score ON punch_scores (score DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_punch_scores_created ON punch_scores (created_at);
CREATE TABLE IF NOT EXISTS punch_nonces (
  nonce TEXT PRIMARY KEY,
  used_at INTEGER NOT NULL
);
