// Tenant-scoped callers (self-serve-channel-onboarding 2.x).
//
// The property that matters: a caller holding one tenant's token must not be
// able to see, name, or send through another tenant's channel — and the refusal
// must look exactly like "no such thing", or the API becomes a tenant-existence
// oracle.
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
import { createTickets, buildEnvelope } from "../src/envelope.js";
import { createConnectionManager } from "../src/connections.js";

const SECRET = "test-media-secret-0123456789";
const ADMIN = "test-admin-token-0123456789";

const stubPlatform = {
  platform: "stub",
  outbound: { mode: "url-keyed", inbound: true },
  inboundModes: ["callback"],
  credentialFields: [{ key: "token", label: "Token", secret: true }],
  createTransport() {
    return { inboundMode: "callback", async start() {}, async stop() {}, async sendText() {} };
  },
};

async function boot() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "fd-bot-tenant-"));
  const cfg = {
    dataDir,
    apiToken: ADMIN,
    credentialKey: "test-credential-key-0123456789",
    mediaSecret: SECRET,
    mediaTtlMs: 60_000,
    publicBaseUrl: null,
    delivery: { timeoutMs: 500, maxAttempts: 1 },
  };
  const registry = createRegistry([stubPlatform]);
  const store = createMemoryStore();
  const acceptance = createAcceptance({ dir: path.join(dataDir, "acc") });
  const deliverer = createDeliverer({ fetchImpl: async () => new Response("ok", { status: 200 }), log: { warn() {}, info() {} } });
  const tickets = createTickets(cfg);
  const connections = createConnectionManager({
    store, registry, acceptance, deliverer, tickets, buildEnvelope, log: { warn() {}, info() {} },
  });
  const app = createApp({ cfg, store, registry, connections, tickets, log: { warn() {}, info() {} } });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    store,
    async close() {
      await new Promise((r) => server.close(r));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const bearer = (t) => ({ authorization: `Bearer ${t}` });
const post = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

const shape = (tenantId) => ({
  platform: "stub",
  ...(tenantId ? { tenantId } : {}),
  credentials: { token: "t" },
  subscriberUrl: "http://subscriber.invalid/api/bots/events",
});

test("a tenant token stamps its own tenant even when the body omits one", async () => {
  const t = await boot();
  try {
    const { token } = await t.store.issueTenantToken("acme");
    const res = await post(`${t.base}/v1/bindings`, shape(), bearer(token));
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.tenantId, "acme");
  } finally {
    await t.close();
  }
});

test("a tenant cannot name another tenant", async () => {
  const t = await boot();
  try {
    const { token } = await t.store.issueTenantToken("acme");
    const res = await post(`${t.base}/v1/bindings`, shape("globex"), bearer(token));
    assert.equal(res.status, 404, "naming another tenant looks like not-found");
  } finally {
    await t.close();
  }
});

test("cross-tenant read, list and send are indistinguishable from missing", async () => {
  const t = await boot();
  try {
    const a = (await t.store.issueTenantToken("acme")).token;
    const b = (await t.store.issueTenantToken("globex")).token;
    const mine = (await (await post(`${t.base}/v1/bindings`, shape(), bearer(b))).json()).id;

    const readOther = await fetch(`${t.base}/v1/bindings/${mine}`, { headers: bearer(a) });
    const readMissing = await fetch(`${t.base}/v1/bindings/b_does_not_exist`, { headers: bearer(a) });
    assert.equal(readOther.status, 404);
    assert.deepEqual(await readOther.json(), await readMissing.json());

    const list = await (await fetch(`${t.base}/v1/bindings`, { headers: bearer(a) })).json();
    assert.equal(list.length, 0, "acme sees none of globex's bindings");

    const sendOther = await post(`${t.base}/v1/send`, { bindingId: mine, chatKey: "c", text: "hi" }, bearer(a));
    const sendMissing = await post(`${t.base}/v1/send`, { bindingId: "b_does_not_exist", chatKey: "c", text: "hi" }, bearer(a));
    assert.equal(sendOther.status, 404);
    assert.deepEqual(await sendOther.json(), await sendMissing.json());
  } finally {
    await t.close();
  }
});

test("a revoked tenant token stops working", async () => {
  const t = await boot();
  try {
    const { token } = await t.store.issueTenantToken("acme");
    assert.equal((await fetch(`${t.base}/v1/bindings`, { headers: bearer(token) })).status, 200);
    await t.store.revokeTenantToken("acme");
    assert.equal((await fetch(`${t.base}/v1/bindings`, { headers: bearer(token) })).status, 401);
  } finally {
    await t.close();
  }
});

test("the deployment key alone is refused on the tenant surface; the internal header still works", async () => {
  const t = await boot();
  try {
    const acme = (await t.store.issueTenantToken("acme")).token;
    const globex = (await t.store.issueTenantToken("globex")).token;
    await post(`${t.base}/v1/bindings`, shape(), bearer(acme));
    await post(`${t.base}/v1/bindings`, shape(), bearer(globex));

    // 全局钥不对外：只带部署钥的租户面请求被拒。
    assert.equal((await fetch(`${t.base}/v1/bindings`, { headers: bearer(ADMIN) })).status, 401);

    // 内网应急：同一把钥走独立 header 仍可跨租户运维。
    const internal = { "x-fd-bot-internal-token": ADMIN };
    const all = await (await fetch(`${t.base}/v1/bindings`, { headers: internal })).json();
    assert.equal(all.length, 2);
    const scoped = await (await fetch(`${t.base}/v1/bindings?tenant=acme`, { headers: internal })).json();
    assert.equal(scoped.length, 1, "admin may narrow with ?tenant=");
  } finally {
    await t.close();
  }
});
