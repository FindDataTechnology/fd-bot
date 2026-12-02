-- 7.2 of self-serve-channel-onboarding: every binding belongs to a tenant.
--
-- Additive-first and fail-closed: prove there is nothing the tightening would
-- reject BEFORE changing the column. An ACTIVE binding with no owner is a bug,
-- not something to guess — raise and refuse to boot instead of attributing it
-- to whoever looks closest.
--
-- Retired rows predate tenantization (tenant_id was added in 002), so no owner
-- was ever recorded for them. They are audit history: never listed, never
-- usable. Attribute them to tenant #0 (`finddata`), the only tenant that
-- existed when they were created. The migration is idempotent; the affected
-- ids are recorded in the change's tasks.md.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM fd_bot_bindings WHERE tenant_id IS NULL AND disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'fd_bot_bindings: active rows with tenant_id IS NULL; claim them before tightening';
  END IF;
END $$;

UPDATE fd_bot_bindings SET tenant_id = 'finddata'
 WHERE tenant_id IS NULL AND disabled_at IS NOT NULL;

-- Idempotent: SET NOT NULL on an already-NOT NULL column is a no-op.
ALTER TABLE fd_bot_bindings ALTER COLUMN tenant_id SET NOT NULL;
