ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS arena_mode TEXT NOT NULL DEFAULT 'AI'
    CHECK (arena_mode IN ('AI', 'STOCKS')),
  ADD COLUMN IF NOT EXISTS chain TEXT NOT NULL DEFAULT 'SOLANA'
    CHECK (chain IN ('SOLANA', 'BASE'));

ALTER TABLE match_moves
  ADD COLUMN IF NOT EXISTS stock_snapshot JSONB;

CREATE INDEX IF NOT EXISTS matches_arena_mode_status_idx
  ON matches (arena_mode, status, created_at DESC);
