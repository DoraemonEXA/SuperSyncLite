-- Backfill once. Operations are immutable, and both old and new Workers
-- insert or delete them in the same transaction as the quota change.
ALTER TABLE users ADD COLUMN storage_used_bytes INTEGER NOT NULL DEFAULT 0;
UPDATE users SET storage_used_bytes = (
  SELECT coalesce(sum(size), 0) FROM operations WHERE user_id = users.id
);

CREATE TRIGGER operation_storage_insert AFTER INSERT ON operations BEGIN
  UPDATE users SET storage_used_bytes = storage_used_bytes + NEW.size WHERE id = NEW.user_id;
END;

CREATE TRIGGER operation_storage_delete AFTER DELETE ON operations BEGIN
  UPDATE users SET storage_used_bytes = storage_used_bytes - OLD.size WHERE id = OLD.user_id;
END;
