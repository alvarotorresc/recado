-- Everything of the service lives in the schema "notify". The job queue keeps its own.

CREATE TABLE notify.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9-]{0,39}$'),
  content_hours integer NOT NULL DEFAULT 72 CHECK (content_hours BETWEEN 1 AND 2160),
  history_days integer NOT NULL DEFAULT 60 CHECK (history_days BETWEEN 1 AND 730),
  max_devices_per_user integer NOT NULL DEFAULT 10 CHECK (max_devices_per_user BETWEEN 1 AND 100),
  -- Devices not registered again for this long are forgotten.
  device_days integer NOT NULL DEFAULT 270 CHECK (device_days BETWEEN 30 AND 730),
  email_daily_limit integer NOT NULL DEFAULT 300 CHECK (email_daily_limit >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Only a digest of the secret is kept.
CREATE TABLE notify.api_keys (
  id text PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  secret_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE notify.credentials (
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('fcm', 'webpush', 'brevo')),
  config_encrypted bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, provider)
);

-- A phone or a browser. The token is encrypted; its keyed digest is what finds it.
CREATE TABLE notify.devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  user_ref text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('fcm', 'webpush')),
  platform text NOT NULL CHECK (platform IN ('android', 'web')),
  target_hash bytea NOT NULL,
  target_encrypted bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, target_hash)
);
CREATE INDEX devices_user_idx ON notify.devices (project_id, user_ref, last_seen_at);

-- What an application asked for. Its row is the only lock for everything that happens to
-- the notification: whoever changes it or its deliveries takes this row first.
CREATE TABLE notify.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  request_hash bytea NOT NULL,
  user_ref text,
  type text NOT NULL,
  priority text NOT NULL CHECK (priority IN ('urgent', 'transactional', 'normal')),
  -- Title, text and address. NULL once purged.
  content_encrypted bytea,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'expired', 'skipped')),
  ttl_seconds integer NOT NULL CHECK (ttl_seconds > 0),
  expires_at timestamptz NOT NULL,
  -- When there is a fallback, the email goes out at fallback_at unless a device has
  -- confirmed by then: waiting -> sent, or waiting -> cancelled.
  fallback text CHECK (fallback IN ('waiting', 'sent', 'cancelled')),
  fallback_at timestamptz,
  acked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (project_id, idempotency_key),
  CHECK ((status = 'pending') = (closed_at IS NULL)),
  CHECK ((fallback IS NULL) = (fallback_at IS NULL))
);
CREATE INDEX notifications_recent_idx ON notify.notifications (project_id, created_at DESC, id);
CREATE INDEX notifications_user_idx ON notify.notifications (project_id, user_ref);
CREATE INDEX notifications_content_idx ON notify.notifications (closed_at)
  WHERE content_encrypted IS NOT NULL;
CREATE INDEX notifications_waiting_idx ON notify.notifications (fallback_at)
  WHERE fallback = 'waiting';

-- One message to one destination.
CREATE TABLE notify.deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL REFERENCES notify.notifications ON DELETE CASCADE,
  project_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('fcm', 'webpush', 'brevo')),
  -- Not a foreign key: devices come and go, and the history stays.
  device_id uuid,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'expired', 'skipped')),
  -- Each queued job is for one turn, so a repeated job finds its turn gone and does nothing.
  turn integer NOT NULL DEFAULT 1,
  due_at timestamptz NOT NULL DEFAULT now(),
  -- Failures of the provider so far, which decide the next wait. Being put off because the
  -- provider is paused does not count.
  retries integer NOT NULL DEFAULT 0,
  code text,
  provider_message_id text,
  -- What the provider told us afterwards, such as "delivered" or "hard_bounce".
  provider_event text,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK ((status IN ('pending', 'sending')) = (closed_at IS NULL))
);
CREATE INDEX deliveries_notification_idx ON notify.deliveries (notification_id);
CREATE INDEX deliveries_open_idx ON notify.deliveries (due_at) WHERE closed_at IS NULL;
CREATE INDEX deliveries_project_idx ON notify.deliveries (project_id, created_at);

-- Written before calling the provider. One without a result means the process died in
-- between, and nobody knows whether the message went out.
CREATE TABLE notify.attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id uuid NOT NULL REFERENCES notify.deliveries ON DELETE CASCADE,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  result text CHECK (result IN ('sent', 'retry', 'permanent', 'misconfigured', 'unknown')),
  code text,
  CHECK ((result IS NULL) = (finished_at IS NULL))
);
CREATE INDEX attempts_delivery_idx ON notify.attempts (delivery_id, id);

-- Consecutive failures of a provider in a project, and until when it is left alone.
CREATE TABLE notify.provider_state (
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  provider text NOT NULL,
  failures integer NOT NULL DEFAULT 0,
  paused_until timestamptz,
  reason text,
  PRIMARY KEY (project_id, provider)
);

CREATE TABLE notify.email_usage (
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  day date NOT NULL,
  sent integer NOT NULL,
  PRIMARY KEY (project_id, day)
);

-- Addresses that bounced or complained, as keyed digests.
CREATE TABLE notify.suppressions (
  project_id uuid NOT NULL REFERENCES notify.projects ON DELETE CASCADE,
  email_hash bytea NOT NULL,
  user_ref text,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, email_hash)
);
