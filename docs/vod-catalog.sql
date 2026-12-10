-- Optional, independent of the sync tables. Safe to run more than once.
CREATE TABLE IF NOT EXISTS vod_catalog (
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id TEXT NOT NULL,
  ids_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (media_type, tmdb_id)
) WITHOUT ROWID;
