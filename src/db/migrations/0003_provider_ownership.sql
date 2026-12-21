-- AI providers become per-user. Existing rows are assigned to the earliest user
-- so the current install keeps working; new users start with an empty list.

ALTER TABLE ai_models ADD COLUMN user_id INTEGER;

UPDATE ai_models
   SET user_id = (SELECT MIN(id) FROM users)
 WHERE user_id IS NULL;

DROP INDEX IF EXISTS idx_provider_model;

CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_owner_model
  ON ai_models(user_id, base_url, model_id);

CREATE INDEX IF NOT EXISTS idx_provider_owner
  ON ai_models(user_id, base_url);
