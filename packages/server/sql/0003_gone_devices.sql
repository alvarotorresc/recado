-- A device that its push service no longer knows. It is kept, without its token, so that an
-- application that lists the devices of a person again does not bring it back.
ALTER TABLE notify.devices ADD COLUMN gone_at timestamptz;
ALTER TABLE notify.devices ALTER COLUMN target_encrypted DROP NOT NULL;
ALTER TABLE notify.devices ADD CHECK ((gone_at IS NULL) = (target_encrypted IS NOT NULL));
