CREATE TABLE IF NOT EXISTS image_jobs (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_key TEXT NOT NULL,
  mask_key TEXT,
  output_key TEXT,
  options_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_image_jobs_status_created ON image_jobs(status, created_at);
