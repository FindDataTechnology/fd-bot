#!/usr/bin/env node
// Backfill tenant ownership for existing bindings.
//
// Deliberately narrow: only bindings you NAME are updated. There is no "infer
// the tenant from the subscriber URL" mode, because a guess that lands a
// customer's channel in the wrong account is worse than leaving it unusable.
//
// Usage (dry-run is the default; pass --apply to write):
//   node scripts/backfill-tenant.mjs --tenant acme --bindings b_1,b_2
//   node scripts/backfill-tenant.mjs --tenant acme --map map.json --apply
//   map.json: { "b_1": "acme", "b_2": "acme", ... }   (overrides --tenant)
//
// Environment: FD_BOT_DATABASE_URL (same variable the service uses).
import { readFileSync } from "node:fs";

function parseArgs(argv) {
  const out = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--tenant") out.tenant = argv[++i];
    else if (a === "--bindings") out.bindings = argv[++i];
    else if (a === "--map") out.map = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const url = process.env.FD_BOT_DATABASE_URL;
if (!url) {
  console.error("FD_BOT_DATABASE_URL is required");
  process.exit(2);
}

// bindingId -> tenantId. Every pair must be named explicitly.
const mapping = {};
if (args.map) {
  for (const [id, tenant] of Object.entries(JSON.parse(readFileSync(args.map, "utf8")))) {
    mapping[id] = String(tenant);
  }
}
if (args.bindings) {
  if (!args.tenant) {
    console.error("--bindings needs --tenant (or use --map)");
    process.exit(2);
  }
  for (const id of String(args.bindings).split(",").map((s) => s.trim()).filter(Boolean)) {
    mapping[id] = args.tenant;
  }
}
const ids = Object.keys(mapping);
if (!ids.length) {
  console.error("nothing to do: pass --tenant + --bindings, or --map");
  process.exit(2);
}

const { default: pg } = await import("pg");
const pool = new pg.Pool({ connectionString: url, max: 2 });
try {
  const { rows } = await pool.query(
    "SELECT id, platform, tenant_id, disabled_at FROM fd_bot_bindings WHERE id = ANY($1)",
    [ids],
  );
  const known = new Map(rows.map((r) => [r.id, r]));

  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) {
    console.error(`no such binding(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  const changes = [];
  for (const id of ids) {
    const row = known.get(id);
    const to = mapping[id];
    if (row.tenant_id === to) continue;
    // Refuse to silently move a channel between tenants; that is a new binding,
    // not an edit.
    if (row.tenant_id && row.tenant_id !== to) {
      console.error(`refusing to move ${id}: ${row.tenant_id} -> ${to} (delete and recreate instead)`);
      process.exit(1);
    }
    changes.push({ id, platform: row.platform, from: row.tenant_id, to });
  }

  if (!changes.length) {
    console.log("nothing to change (all listed bindings already owned as requested)");
  } else {
    for (const c of changes) console.log(`${c.id} (${c.platform}): ${c.from ?? "<none>"} -> ${c.to}`);
    if (!args.apply) {
      console.log(`\ndry run: ${changes.length} binding(s) would change. Re-run with --apply.`);
    } else {
      for (const c of changes) {
        await pool.query(
          "UPDATE fd_bot_bindings SET tenant_id = $2 WHERE id = $1 AND (tenant_id IS NULL OR tenant_id = $2)",
          [c.id, c.to],
        );
      }
      const left = await pool.query("SELECT count(*)::int AS n FROM fd_bot_bindings WHERE disabled_at IS NULL AND tenant_id IS NULL");
      console.log(`\napplied ${changes.length}. still unowned (unusable): ${left.rows[0].n}`);
    }
  }
} finally {
  await pool.end();
}
