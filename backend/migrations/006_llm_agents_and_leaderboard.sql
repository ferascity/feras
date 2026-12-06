-- LLM Chess Agents: encrypted API key storage, custom strategy playbooks,
-- self-learning post-game skill memory, and per-move reasoning / legality tracking.

ALTER TABLE agent_profiles
  ADD COLUMN IF NOT EXISTS playbook TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS api_key_encrypted TEXT;

CREATE TABLE IF NOT EXISTS agent_memory (
  id            BIGSERIAL PRIMARY KEY,
  profile_id    TEXT NOT NULL,
  match_id      TEXT,
  category      TEXT NOT NULL DEFAULT 'POST_GAME'
                  CHECK (category IN ('POST_GAME', 'BLUNDER', 'OPENING', 'OPERATOR')),
  lesson        TEXT NOT NULL,
  eval_swing_cp INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS agent_memory_profile_idx
  ON agent_memory (profile_id, created_at DESC);

ALTER TABLE match_moves
  ADD COLUMN IF NOT EXISTS reasoning TEXT,
  ADD COLUMN IF NOT EXISTS illegal_attempts INTEGER NOT NULL DEFAULT 0;
