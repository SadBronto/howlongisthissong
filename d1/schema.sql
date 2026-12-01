-- ============================================================
-- HowLongIsThisSong — Cloudflare D1 Schema
-- Run via: wrangler d1 execute howlongisthissong --remote --file=d1/schema.sql
-- ============================================================

CREATE TABLE IF NOT EXISTS tracks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  title          TEXT    NOT NULL,
  artist         TEXT,
  album          TEXT,
  duration_ms    INTEGER NOT NULL,
  disambiguation TEXT,        -- "live", "radio edit", "demo", etc.
  isrc           TEXT,        -- International Standard Recording Code
  release_year   INTEGER,
  mb_id          TEXT UNIQUE, -- MusicBrainz recording GUID
  genre          TEXT,        -- top genre tag; filled lazily via MusicBrainz API
  popularity     INTEGER      -- Spotify popularity 0–100; -1 = not on Spotify; NULL = unchecked
);

-- Full-text search index (title + artist + album)
-- content table = FTS reads data from tracks, not stored twice
-- tokenize='porter ascii' = stemming so "loving" finds "love", etc.
CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
  title,
  artist,
  album,
  content='tracks',
  content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2'
);

-- Keep FTS in sync on insert
CREATE TRIGGER IF NOT EXISTS tracks_ai AFTER INSERT ON tracks BEGIN
  INSERT INTO tracks_fts(rowid, title, artist, album)
  VALUES (new.id, new.title, new.artist, new.album);
END;

-- Keep FTS in sync on delete
CREATE TRIGGER IF NOT EXISTS tracks_ad AFTER DELETE ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
  VALUES ('delete', old.id, old.title, old.artist, old.album);
END;

-- Keep FTS in sync on update — only fires when searchable text actually changes,
-- NOT on popularity/genre/release_year updates (saves ~2 wasted writes per enrichment)
CREATE TRIGGER IF NOT EXISTS tracks_au AFTER UPDATE OF title, artist, album ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
  VALUES ('delete', old.id, old.title, old.artist, old.album);
  INSERT INTO tracks_fts(rowid, title, artist, album)
  VALUES (new.id, new.title, new.artist, new.album);
END;

-- Indexes
CREATE INDEX IF NOT EXISTS idx_duration   ON tracks(duration_ms);
CREATE INDEX IF NOT EXISTS idx_isrc       ON tracks(isrc)       WHERE isrc       IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mb_id      ON tracks(mb_id)      WHERE mb_id      IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_popularity ON tracks(popularity)  WHERE popularity IS NOT NULL;

-- Error history (written by the worker's recordError(); read with `npm run errors`).
-- No AUTOINCREMENT and no index on purpose: keeps each logged error to ~1 row written.
-- Rows older than 30 days are pruned hourly by the cron.
CREATE TABLE IF NOT EXISTS error_log (
  id      INTEGER PRIMARY KEY,
  ts      INTEGER NOT NULL,            -- unix ms
  kind    TEXT    NOT NULL,            -- d1_overloaded | d1_timeout | d1_error | exception
  route   TEXT,                        -- /search, /versions, cron:popularity, cron:genre
  path    TEXT,                        -- fts | wildcard | duration | filters | artists (+grouped)
  status  INTEGER,
  ms      INTEGER,                     -- how long the request ran before failing
  message TEXT,
  query   TEXT,                        -- the search URL query string, truncated
  count   INTEGER NOT NULL DEFAULT 1   -- >1 on "N more suppressed" rollup rows
);
