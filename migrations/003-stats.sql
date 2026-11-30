-- Per-binding traffic counters and outbound health (self-serve-channel-onboarding
-- 6.1/6.2), plus the index the callback path needs at scale.
--
-- Counters live beside the binding rather than in a separate event table: the
-- caller asks "how much did this channel carry", not "show me every message".
-- Inbound is counted when an envelope is accepted; outbound when a send call
-- succeeds or fails. No business meaning is attached — billing still belongs to
-- the caller.

CREATE TABLE IF NOT EXISTS fd_bot_binding_stats (
  binding_id       TEXT PRIMARY KEY,
  inbound          BIGINT NOT NULL DEFAULT 0,
  outbound         BIGINT NOT NULL DEFAULT 0,
  outbound_failed  BIGINT NOT NULL DEFAULT 0,
  -- Consecutive outbound failures. Reset by any success; a binding that crosses
  -- the threshold is disabled and says why on its next send.
  consecutive_fail INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  updated_at       BIGINT NOT NULL
);

-- The callback path looks a binding up by (platform, callback_secret). Without
-- this it was a full scan of every binding on every inbound message — fine with
-- seven rows, untenable with thousands of tenants.
CREATE INDEX IF NOT EXISTS idx_fd_bot_bindings_callback
  ON fd_bot_bindings (platform, callback_secret) WHERE disabled_at IS NULL;
