// Binding store: memory (dev/test) and Postgres (deployment).
//
// Public shape of a stored binding, as the API layer sees it:
//   { id, platform, credentials(encrypted blob), subscriberUrl, deliveryToken,
//     inboundMode, label, createdAt, disabledAt }
//
// `toPublic()` is the ONLY function that turns a row into a response body, and
// it deliberately drops the credential blob and the delivery token. Keeping one
// such function is what makes "credentials never leave the service" greppable.
import { hashToken, newId, newToken, tokenMatches } from "./ids.js";
import { encryptCredentials, decryptCredentials } from "./credentials.js";

export function toPublic(row, { adapter = null } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    platform: row.platform,
    // Whose channel this is. Returned because the caller asking already owns it;
    // it is an account identifier, not a secret.
    tenantId: row.tenantId ?? null,
    label: row.label ?? null,
    inboundMode: row.inboundMode,
    // Shape only: which fields the operator has filled in. Never values.
    credentials: { configured: Object.keys(row.credentials).filter((k) => String(row.credentials[k] ?? "").trim()) },
    outbound: adapter ? { mode: adapter.outbound.mode, inbound: adapter.outbound.inbound } : null,
    inboundModes: adapter?.inboundModes ?? [],
    // The URL the operator pastes into the platform console. Its secret is
    // PUBLIC BY NECESSITY (it travels in a URL the platform is configured with),
    // and it is a DIFFERENT secret from deliveryToken — knowing the callback
    // path must not let a caller forge envelopes to the subscriber.
    callbackUrl: row.callbackSecret ? `/v1/callbacks/${row.platform}/${row.callbackSecret}` : null,
    createdAt: row.createdAt,
    disabledAt: row.disabledAt ?? null,
  };
}

function shape({ id, platform, tenantId, credentials, subscriberUrl, deliveryToken, callbackSecret, inboundMode, label, createdAt, disabledAt }) {
  return {
    id,
    platform,
    tenantId: tenantId ?? null,
    credentials,
    subscriberUrl,
    deliveryToken,
    callbackSecret: callbackSecret ?? null,
    inboundMode,
    label: label ?? null,
    createdAt,
    disabledAt: disabledAt ?? null,
  };
}

function bump(stats, id, { inbound = 0, outbound = 0, outboundFailed = 0, reset = false, error = null }) {
  const cur = stats.get(id) ?? { inbound: 0, outbound: 0, outboundFailed: 0, consecutiveFail: 0, lastError: null, updatedAt: null };
  const next = {
    inbound: cur.inbound + inbound,
    outbound: cur.outbound + outbound,
    outboundFailed: cur.outboundFailed + outboundFailed,
    consecutiveFail: reset ? 0 : outboundFailed ? cur.consecutiveFail + 1 : cur.consecutiveFail,
    lastError: outboundFailed ? error : cur.lastError,
    updatedAt: Date.now(),
  };
  stats.set(id, next);
  return next;
}

export function createMemoryStore() {
  const rows = new Map();
  const tenantTokens = new Map();
  const stats = new Map();
  return {
    kind: "memory",
    async migrate() {},
    // Dev/test only: values stay in plaintext in this process. The PG store is
    // the one that must survive a disk being read, and it encrypts at rest
    // (credentials.js). Round-tripping the cipher here would only add a failure
    // mode that no deployment exercises — the crypto has its own test.
    async create({ platform, tenantId, credentials, subscriberUrl, inboundMode, label, deliveryToken: given }) {
      const row = shape({
        id: newId("b"),
        platform,
        tenantId: tenantId ?? null,
        credentials: { ...credentials },
        subscriberUrl,
        // The subscriber owns the token it will check, so it may supply one.
        // Random when absent (server decides).
        deliveryToken: given || newToken(),
        callbackSecret: newToken(),
        inboundMode,
        label,
        createdAt: Date.now(),
      });
      rows.set(row.id, row);
      return row;
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    // Onboarding converges on (tenant, platform): one live channel per pair.
    async findActive({ platform, tenantId }) {
      if (!platform || !tenantId) return null;
      for (const row of rows.values()) {
        if (!row.disabledAt && row.platform === platform && row.tenantId === tenantId) return row;
      }
      return null;
    },
    async updateCredentials(id, credentials) {
      const row = rows.get(id);
      if (!row || row.disabledAt) return null;
      row.credentials = { ...credentials };
      return row;
    },
    async rotateCallback(id) {
      const row = rows.get(id);
      if (!row || row.disabledAt) return null;
      row.callbackSecret = newToken();
      return row;
    },
    async list({ tenantId } = {}) {
      return [...rows.values()].filter(
        (r) => !r.disabledAt && (tenantId === undefined || r.tenantId === tenantId),
      );
    },
    async disable(id) {
      const row = rows.get(id);
      if (!row) return false;
      row.disabledAt = Date.now();
      return true;
    },
    async issueTenantToken(tenantId) {
      const token = newToken();
      tenantTokens.set(tenantId, { hash: hashToken(token), createdAt: Date.now(), revokedAt: null });
      return { tenantId, token };
    },
    async tenantForToken(token) {
      const hash = hashToken(token);
      for (const [tenantId, row] of tenantTokens) {
        if (!row.revokedAt && tokenMatches(hash, row.hash)) return tenantId;
      }
      return null;
    },
    async revokeTenantToken(tenantId) {
      const row = tenantTokens.get(tenantId);
      if (!row || row.revokedAt) return false;
      row.revokedAt = Date.now();
      return true;
    },
    async findByCallback(platform, secret) {
      for (const row of rows.values()) {
        if (!row.disabledAt && row.platform === platform && tokenMatches(secret, row.callbackSecret)) return row;
      }
      return null;
    },
    async bumpInbound(id) { bump(stats, String(id), { inbound: 1 }); },
    async recordSend(id, { ok, error = null }) {
      bump(stats, String(id), ok ? { outbound: 1, reset: true } : { outboundFailed: 1, error });
    },
    async statsOf(id) { return stats.get(String(id)) ?? { inbound: 0, outbound: 0, outboundFailed: 0, consecutiveFail: 0, lastError: null, updatedAt: null }; },
    async statsByTenant(tenantId) {
      const out = { inbound: 0, outbound: 0, outboundFailed: 0, bindings: 0 };
      for (const row of rows.values()) {
        if (row.tenantId !== tenantId || row.disabledAt) continue;
        // A binding with no traffic yet still IS a binding; only its counters
        // are zero. Joining on stats alone reported "0 bindings" for a tenant
        // that had channels but had not carried a message.
        out.bindings += 1;
        const st = stats.get(row.id);
        if (!st) continue;
        out.inbound += st.inbound;
        out.outbound += st.outbound;
        out.outboundFailed += st.outboundFailed;
      }
      return out;
    },
    async close() {},
  };
}

export async function createPgStore({ connectionString, credentialKey, migrate = true }) {
  // Imported lazily so a dev run without the dependency installed still starts
  // in memory mode instead of failing at module load.
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString, max: 5 });
  if (migrate) await runMigrations(pool);

  const rowOf = (r) =>
    shape({
      id: r.id,
      platform: r.platform,
      tenantId: r.tenant_id ?? null,
      credentials: decryptCredentials(credentialKey, r.credentials),
      subscriberUrl: r.subscriber_url,
      deliveryToken: r.delivery_token,
      callbackSecret: r.callback_secret,
      inboundMode: r.inbound_mode,
      label: r.label,
      createdAt: Number(r.created_at),
      disabledAt: r.disabled_at === null ? null : Number(r.disabled_at),
    });

  return {
    kind: "pg",
    async migrate() {
      await runMigrations(pool);
    },
    async create({ platform, tenantId, credentials, subscriberUrl, inboundMode, label, deliveryToken: given }) {
      const id = newId("b");
      const deliveryToken = given || newToken();
      const callbackSecret = newToken();
      const createdAt = Date.now();
      await pool.query(
        `INSERT INTO fd_bot_bindings (id, platform, tenant_id, credentials, subscriber_url, delivery_token, callback_secret, inbound_mode, label, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, platform, tenantId ?? null, encryptCredentials(credentialKey, credentials), subscriberUrl, deliveryToken, callbackSecret, inboundMode, label ?? null, createdAt],
      );
      return shape({ id, platform, tenantId: tenantId ?? null, credentials, subscriberUrl, deliveryToken, callbackSecret, inboundMode, label, createdAt });
    },
    async get(id) {
      const { rows } = await pool.query("SELECT * FROM fd_bot_bindings WHERE id = $1", [id]);
      return rows.length ? rowOf(rows[0]) : null;
    },
    // Onboarding converges on (tenant, platform): one live channel per pair.
    // Read-then-create is not atomic; two simultaneous first submissions can
    // still race. shortcut: add a partial unique index when concurrent submits
    // become real; the onboarding page submits one at a time today.
    async findActive({ platform, tenantId }) {
      if (!platform || !tenantId) return null;
      const { rows } = await pool.query(
        "SELECT * FROM fd_bot_bindings WHERE platform = $1 AND tenant_id = $2 AND disabled_at IS NULL ORDER BY created_at LIMIT 1",
        [platform, tenantId],
      );
      return rows.length ? rowOf(rows[0]) : null;
    },
    async updateCredentials(id, credentials) {
      const { rows } = await pool.query(
        "UPDATE fd_bot_bindings SET credentials = $2 WHERE id = $1 AND disabled_at IS NULL RETURNING *",
        [id, encryptCredentials(credentialKey, credentials)],
      );
      return rows.length ? rowOf(rows[0]) : null;
    },
    async rotateCallback(id) {
      const { rows } = await pool.query(
        "UPDATE fd_bot_bindings SET callback_secret = $2 WHERE id = $1 AND disabled_at IS NULL RETURNING *",
        [id, newToken()],
      );
      return rows.length ? rowOf(rows[0]) : null;
    },
    async list({ tenantId } = {}) {
      const { rows } = tenantId === undefined
        ? await pool.query("SELECT * FROM fd_bot_bindings WHERE disabled_at IS NULL ORDER BY created_at")
        : await pool.query("SELECT * FROM fd_bot_bindings WHERE disabled_at IS NULL AND tenant_id = $1 ORDER BY created_at", [tenantId]);
      return rows.map(rowOf);
    },
    async disable(id) {
      const { rowCount } = await pool.query(
        "UPDATE fd_bot_bindings SET disabled_at = $2 WHERE id = $1 AND disabled_at IS NULL",
        [id, Date.now()],
      );
      return rowCount > 0;
    },
    async issueTenantToken(tenantId) {
      const token = newToken();
      await pool.query(
        `INSERT INTO fd_bot_tenant_tokens (tenant_id, token_hash, created_at, revoked_at)
         VALUES ($1,$2,$3,NULL)
         ON CONFLICT (tenant_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, created_at = EXCLUDED.created_at, revoked_at = NULL`,
        [tenantId, hashToken(token), Date.now()],
      );
      return { tenantId, token };
    },
    async tenantForToken(token) {
      // Direct lookup by hash: thousands of tenants must not mean a full scan on
      // every API call. The stored value is the hash, so a DB dump yields no
      // usable token.
      const { rows } = await pool.query(
        "SELECT tenant_id FROM fd_bot_tenant_tokens WHERE token_hash = $1 AND revoked_at IS NULL",
        [hashToken(token)],
      );
      return rows.length ? rows[0].tenant_id : null;
    },
    async revokeTenantToken(tenantId) {
      const { rowCount } = await pool.query(
        "UPDATE fd_bot_tenant_tokens SET revoked_at = $2 WHERE tenant_id = $1 AND revoked_at IS NULL",
        [tenantId, Date.now()],
      );
      return rowCount > 0;
    },
    async findByCallback(platform, secret) {
      // Indexed lookup (migration 003). The callback path used to list every
      // binding on every inbound message.
      const { rows } = await pool.query(
        "SELECT * FROM fd_bot_bindings WHERE platform = $1 AND callback_secret = $2 AND disabled_at IS NULL",
        [platform, secret],
      );
      return rows.length ? rowOf(rows[0]) : null;
    },
    async bumpInbound(id) {
      await pool.query(
        `INSERT INTO fd_bot_binding_stats (binding_id, inbound, updated_at) VALUES ($1, 1, $2)
         ON CONFLICT (binding_id) DO UPDATE SET inbound = fd_bot_binding_stats.inbound + 1, updated_at = EXCLUDED.updated_at`,
        [String(id), Date.now()],
      );
    },
    async recordSend(id, { ok, error = null }) {
      if (ok) {
        await pool.query(
          `INSERT INTO fd_bot_binding_stats (binding_id, outbound, consecutive_fail, updated_at) VALUES ($1, 1, 0, $2)
           ON CONFLICT (binding_id) DO UPDATE SET outbound = fd_bot_binding_stats.outbound + 1, consecutive_fail = 0, last_error = NULL, updated_at = EXCLUDED.updated_at`,
          [String(id), Date.now()],
        );
      } else {
        await pool.query(
          `INSERT INTO fd_bot_binding_stats (binding_id, outbound_failed, consecutive_fail, last_error, updated_at) VALUES ($1, 1, 1, $2, $3)
           ON CONFLICT (binding_id) DO UPDATE SET outbound_failed = fd_bot_binding_stats.outbound_failed + 1,
             consecutive_fail = fd_bot_binding_stats.consecutive_fail + 1, last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at`,
          [String(id), String(error ?? "").slice(0, 300), Date.now()],
        );
      }
    },
    async statsOf(id) {
      const { rows } = await pool.query("SELECT * FROM fd_bot_binding_stats WHERE binding_id = $1", [String(id)]);
      if (!rows.length) return { inbound: 0, outbound: 0, outboundFailed: 0, consecutiveFail: 0, lastError: null, updatedAt: null };
      const r = rows[0];
      return {
        inbound: Number(r.inbound),
        outbound: Number(r.outbound),
        outboundFailed: Number(r.outbound_failed),
        consecutiveFail: Number(r.consecutive_fail),
        lastError: r.last_error,
        updatedAt: Number(r.updated_at),
      };
    },
    async statsByTenant(tenantId) {
      const { rows } = await pool.query(
        `SELECT COALESCE(SUM(s.inbound),0)::bigint AS inbound,
                COALESCE(SUM(s.outbound),0)::bigint AS outbound,
                COALESCE(SUM(s.outbound_failed),0)::bigint AS failed,
                COUNT(*)::int AS bindings
           FROM fd_bot_bindings b LEFT JOIN fd_bot_binding_stats s ON s.binding_id = b.id
          WHERE b.tenant_id = $1 AND b.disabled_at IS NULL`,
        [tenantId],
      );
      const r = rows[0] ?? {};
      return { inbound: Number(r.inbound ?? 0), outbound: Number(r.outbound ?? 0), outboundFailed: Number(r.failed ?? 0), bindings: Number(r.bindings ?? 0) };
    },
    async close() {
      await pool.end();
    },
  };
}

async function runMigrations(pool) {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(here, "..", "migrations");
  const files = (await import("node:fs")).readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    const sql = readFileSync(path.join(dir, f), "utf8");
    await pool.query(sql);
  }
}

export async function createStore(cfg) {
  if (cfg.databaseUrl) {
    return createPgStore({ connectionString: cfg.databaseUrl, credentialKey: cfg.credentialKey });
  }
  return createMemoryStore();
}
