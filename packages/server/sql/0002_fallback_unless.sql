-- What keeps the email of a fallback from going out: a device that confirms, or a push service
-- that accepts the push.
ALTER TABLE notify.notifications ADD COLUMN fallback_unless text
  CHECK (fallback_unless IN ('confirmed', 'accepted'));
UPDATE notify.notifications SET fallback_unless = 'confirmed' WHERE fallback IS NOT NULL;
ALTER TABLE notify.notifications ADD CHECK ((fallback IS NULL) = (fallback_unless IS NULL));
