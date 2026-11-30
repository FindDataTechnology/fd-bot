-- Tenant ownership for IM channels.
--
-- Before this, a binding belonged to nobody: the subscriber URL was the only
-- clue, so any caller holding the deployment token could read, send through or
-- disable any binding. `tenant_id` makes "whose channel is this" a stored fact
-- instead of an inference.
--
-- Nullable on purpose: the backfill (scripts/backfill-tenant.mjs) fills only
-- bindings whose owner is actually known. A binding with no tenant stays
-- unusable rather than being guessed into someone else's account; the NOT NULL
-- tightening is a later, separate migration once every live binding is claimed.

ALTER TABLE fd_bot_bindings ADD COLUMN IF NOT EXISTS tenant_id TEXT;

-- Per-tenant caller credentials. Only the hash is stored: the token is shown
-- once at issue time, the way an API key should be. Revocation is a timestamp so
-- "this token worked yesterday" stays auditable.
CREATE TABLE IF NOT EXISTS fd_bot_tenant_tokens (
  tenant_id   TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  revoked_at  BIGINT
);

CREATE INDEX IF NOT EXISTS idx_fd_bot_bindings_tenant
  ON fd_bot_bindings (tenant_id) WHERE disabled_at IS NULL;
