// Per-channel counters and the failure brake (self-serve-channel-onboarding
// 6.1/6.2).
//
// Two properties: a tenant can read how much its channels carried, and a channel
// that keeps failing gets disabled LOUDLY (an explicit 409), never a quiet stream
// of "ok:false" that looks like the platform being flaky forever.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { createMemoryStore } from "../src/bindings.js";
import { createRegistry } from "../src/registry.js";
import { createAcceptance } from "../src/acceptance.js";
import { createDeliverer } from "../src/deliverer.js";
import { createTickets } from "../src/envelope.js";
import { createConnectionManager } from "../src/connections.js";

const SECRET = "test-media-secret-0123456789";
const ADMIN = "test-admin-token-0123456789";
process.env.FD_BOT_SEND_FAIL_LIMIT = "3";

const platform = (sendText) => ({
  platform: "stub",
  outbound: { mode: "url-keyed", inbound: true },
  inboundModes: ["callback"],
  credentialFields: [{ key: "token", label: "Token", secret: true }],
  createTransport() {
    return { inboundMode: "callback", async start() {}, async stop() {}, sendText };
  },
});

async function boot(sendText) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "fd-bot-usage-"));
  const cfg = {
    dataDir, apiToken: ADMIN, credentialKey: "test-credential-key-0123456789",
    mediaSecret: SECRET, mediaTtlMs: 60_000, publicBaseUrl: null,
    delivery: { timeoutMs: 500, maxAttempts: 1 },
  };
  const registry = createRegistry([platform(sendText)]);
  const store = createMemoryStore();
  const acceptance = createAcceptance({ dir: path.join(dataDir, "acc") });
  const deliverer = createDeliverer({ fetchImpl: async () => new Response("ok", { status: 200 }), log: { warn() {}, info() {} } });
  const tickets = createTickets(cfg);
  const connections = createConnectionManager({ store, registry, acceptance, deliverer, tickets, buildEnvelope: (await import("../src/envelope.js")).buildEnvelope, log: { warn() {}, info() {} } });
  const app = createApp({ cfg, store, registry, connections, tickets, log: { warn() {}, info() {} } });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    store,
    connections,
    async close() { await new Promise((r) => server.close(r)); rmSync(dataDir, { recursive: true, force: true }); },
  };
}
const bearer = (t) => ({ authorization: `Bearer ${t}` });
const post = (url, body, h = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });

test("a tenant reads its own traffic; another tenant's stays invisible", async () => {
  const t = await boot(async () => {});
  try {
    const acme = (await t.store.issueTenantToken("acme")).token;
    const created = await (await post(`${t.base}/v1/bindings`, {
      platform: "stub",
      credentials: { token: "t" },
      subscriberUrl: "http://subscriber.invalid/x",
    }, bearer(acme))).json();
    await post(`${t.base}/v1/send`, { bindingId: created.id, chatKey: "c", text: "hi" }, bearer(acme));
    await t.store.bumpInbound(created.id);

    // A second channel with no traffic: it still counts as a binding, with
    // zero counters. Reporting "0 bindings" for a tenant that has channels was
    // the bug this pins.
    await post(`${t.base}/v1/bindings`, {
      platform: "stub",
      credentials: { token: "t" },
      subscriberUrl: "http://subscriber.invalid/y",
    }, bearer(acme));

    const usage = await (await fetch(`${t.base}/v1/usage`, { headers: bearer(acme) })).json();
    assert.equal(usage.tenantId, "acme");
    assert.equal(usage.outbound, 1);
    assert.equal(usage.inbound, 1);
    assert.equal(usage.bindings, 2, "channels without traffic still count");

    const globex = (await t.store.issueTenantToken("globex")).token;
    const other = await (await fetch(`${t.base}/v1/usage`, { headers: bearer(globex) })).json();
    assert.equal(other.tenantId, "globex");
    assert.equal(other.inbound + other.outbound, 0, "a tenant never sees another's counters");
  } finally {
    await t.close();
  }
});

test("repeated send failures disable the channel with an explicit 409", async () => {
  const t = await boot(async () => { throw new Error("platform says no"); });
  try {
    const acme = (await t.store.issueTenantToken("acme")).token;
    const created = await (await post(`${t.base}/v1/bindings`, {
      platform: "stub", credentials: { token: "t" }, subscriberUrl: "http://subscriber.invalid/x",
    }, bearer(acme))).json();

    const verdicts = [];
    for (let i = 0; i < 3; i++) {
      const r = await post(`${t.base}/v1/send`, { bindingId: created.id, chatKey: "c", text: "hi" }, bearer(acme));
      verdicts.push({ status: r.status, body: await r.json() });
    }
    assert.equal(verdicts[0].status, 200);
    assert.equal(verdicts[1].status, 200);
    assert.equal(verdicts[2].status, 409, "the third failure crosses the limit and says so");
    assert.equal(verdicts[2].body.error, "binding disabled");

    const after = await post(`${t.base}/v1/send`, { bindingId: created.id, chatKey: "c", text: "hi" }, bearer(acme));
    assert.equal(after.status, 404, "a disabled binding is gone, not silently retried");
  } finally {
    await t.close();
  }
});

test("inbound is counted for BOTH inbound shapes (the ingest funnel)", async () => {
  // Long-connection platforms never touch the HTTP callback route; counting in
  // the route would have left every WeCom-智能机器人 message invisible to usage.
  const t = await boot(async () => {});
  try {
    const acme = (await t.store.issueTenantToken("acme")).token;
    const created = await (await post(`${t.base}/v1/bindings`, {
      platform: "stub", credentials: { token: "t" }, subscriberUrl: "http://subscriber.invalid/x",
    }, bearer(acme))).json();
    const row = await t.store.get(created.id);
    await t.connections.ingest(row, { platformMessageId: `m-${Date.now()}`, chatKey: "c", text: "hello" });
    const stats = await t.store.statsOf(created.id);
    assert.equal(stats.inbound, 1);
  } finally {
    await t.close();
  }
});
