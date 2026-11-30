#!/usr/bin/env node
// Issue a per-tenant caller token for fd-bot.
//
// The token is printed ONCE and only its hash is stored. Re-issuing replaces the
// previous token for that tenant (the old one stops working immediately), so a
// rotation is "run this again", not "remember to revoke".
//
// Usage:
//   FD_BOT_DATABASE_URL=postgres://... node scripts/issue-tenant-token.mjs --tenant acme
//   ... --revoke   (no new token; just stop the current one)
import { createStore } from "../src/bindings.js";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
}

const tenant = arg("--tenant");
const url = process.env.FD_BOT_DATABASE_URL;
if (!tenant) {
  console.error("--tenant is required");
  process.exit(2);
}
if (!url) {
  console.error("FD_BOT_DATABASE_URL is required (this command writes real state)");
  process.exit(2);
}

const store = await createStore({
  databaseUrl: url,
  credentialKey: process.env.FD_BOT_CREDENTIAL_KEY || "unused-for-tokens",
});

try {
  if (process.argv.includes("--revoke")) {
    const ok = await store.revokeTenantToken(tenant);
    console.log(ok ? `revoked the token for ${tenant}` : `no active token for ${tenant}`);
  } else {
    const { token } = await store.issueTenantToken(tenant);
    console.log(`tenant: ${tenant}`);
    console.log(`token:  ${token}`);
    console.log("\nThis is the only time the token is shown. It replaces any previous token for this tenant.");
  }
} finally {
  await store.close?.();
}
