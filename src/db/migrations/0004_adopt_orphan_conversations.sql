-- Pre-auth conversations (root node without user_id) were backfilled as user_id 0
-- and became invisible after ADR-024. If this instance has exactly one user, adopt
-- them so the owner keeps their history. Multi-user instances must reassign manually.

UPDATE conversations
   SET user_id = (SELECT MIN(id) FROM users)
 WHERE user_id = 0
   AND (SELECT COUNT(*) FROM users) = 1;
