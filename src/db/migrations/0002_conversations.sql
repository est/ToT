-- Conversations become first-class rows so ownership (user_id) no longer has to be
-- derived from the root chat node. See ADR-024 / ADR-025.

CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  model_id   TEXT,
  meta       TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversation_user ON conversations(user_id, updated_at DESC);

-- Backfill conversations from existing root nodes (prefix_idx = empty).
-- OR IGNORE keeps this safe to re-run. Nodes whose root has no user_id are
-- backfilled with user_id 0 and are therefore inaccessible until reassigned.
INSERT OR IGNORE INTO conversations (id, user_id, title, created_at, updated_at)
SELECT
  conv_id,
  COALESCE(user_id, 0),
  COALESCE(NULLIF(title, ''), substr(user_content, 1, 60), ''),
  created_at,
  created_at
FROM chat_nodes
WHERE prefix_idx = X''
ORDER BY created_at ASC;

CREATE INDEX IF NOT EXISTS idx_node_conv_created ON chat_nodes(conv_id, created_at);
