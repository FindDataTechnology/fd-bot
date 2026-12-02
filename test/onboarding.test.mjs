// Self-serve onboarding API (self-serve-channel-onboarding 3.1 / 3.3 / 4.1).
//
// Three properties, each with a red proof:
//   · repeated submission converges on ONE binding and keeps its callback URL;
//   · rotation kills the old callback path and activates the new one at once;
//   · a failing platform handshake is refused BEFORE saving, classified as
//     unreachable / bad-signature / invalid-credentials.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import wecom from "../src/adapters/wecom.js";

const SECRET = "test-media-secret-0123456789";
const ADMIN = "test-admin-token-0123456789";

function stubAdapter({ onVerify } = {}) {
  const state = { probes: 0 };
  const adapter = {
    platform: "stub",
    outbound: { mode: "url-keyed", inbound: true },
    inboundModes: ["callback"],
    credentialFields: [{ key: "token", label: "Token", secret: true }],
    createTransport() {
      return { inboundMode: "callback", async start() {}, async stop() {}, async sendText() {} };
    },
    async parseCallback({ raw }) {
      const body = JSON.parse(raw.toString("utf8"));
      if (body.handshake) return { handshake: "echo-ok" };
      return { message: { chatKey: "c1", text: body.text, platformMessageId: body.id ?? null } };
    },
    async verifyCredentials({ credentials }) {
      state.probes += 1;
      if (onVerify) await onVerify(credentials);
      return { ok: true };
    },
  };
  return { adapter, state };
}

async function boot({ adapters, fetchImpl = null } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "fd-bot-onboard-"));
  const cfg = {
    dataDir,
    apiToken: ADMIN,
    credentialKey: "test-credential-key-0123456789",
    mediaSecret: SECRET,
    mediaTtlMs: 60_000,
    publicBaseUrl: "https://bot.test",
    delivery: { timeoutMs: 500, maxAttempts: 1 },
  };
  const registry = createRegistry(adapters);
  const store = createMemoryStore();
  const acceptance = createAcceptance({ dir: path.join(dataDir, "acc") });
  const delivered = [];
  const deliverer = createDeliverer({
    timeoutMs: 500,
    maxAttempts: 1,
    fetchImpl: async (url, init) => {
      delivered.push(JSON.parse(init.body));
      return new Response("ok", { status: 200 });
    },
    log: { warn() {}, info() {} },
  });
  const tickets = createTickets(cfg);
  const connections = createConnectionManager({
    store, registry, acceptance, deliverer, tickets, buildEnvelope, log: { warn() {}, info() {} },
  });
  const app = createApp({ cfg, store, registry, connections, tickets, log: { warn() {}, info() {} }, fetchImpl });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token } = await store.issueTenantToken("acme");
  return {
    base,
    store,
    token,
    delivered,
    async close() {
      await new Promise((r) => server.close(r));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const post = (url, body, t, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${t.token}`, ...headers },
    body: JSON.stringify(body),
  });

const onboardBody = (extra = {}) => ({
  platform: "stub",
  tenantId: "acme",
  credentials: { token: "t-1" },
  subscriberUrl: "https://acme.test/fd-bot/events",
  ...extra,
});

test("3.1 repeated onboarding converges on one binding with the same callback URL", async () => {
  const { adapter, state } = stubAdapter();
  const t = await boot({ adapters: [adapter] });
  try {
    const first = await post(`${t.base}/v1/onboarding`, onboardBody(), t);
    assert.equal(first.status, 201);
    const a = await first.json();
    assert.equal(a.converged, false);
    assert.equal(a.tenantId, "acme");
    assert.match(a.callbackUrl, /^https:\/\/bot\.test\/v1\/callbacks\/stub\//);

    const second = await post(`${t.base}/v1/onboarding`, onboardBody(), t);
    assert.equal(second.status, 200);
    const b = await second.json();
    assert.equal(b.converged, true);
    assert.equal(b.id, a.id, "the second submit is the same channel");
    assert.equal(b.callbackUrl, a.callbackUrl, "the pasted URL must not change");

    assert.equal((await t.store.list({ tenantId: "acme" })).length, 1, "no second binding exists");
    assert.equal(state.probes, 2, "both submissions really called the platform");
  } finally {
    await t.close();
  }
});

test("3.3 rotating the callback kills the old path and activates the new one immediately", async () => {
  const { adapter } = stubAdapter();
  const t = await boot({ adapters: [adapter] });
  try {
    const created = await (await post(`${t.base}/v1/onboarding`, onboardBody(), t)).json();
    const oldUrl = created.callbackUrl;

    const rotated = await post(`${t.base}/v1/bindings/${created.id}/rotate-callback`, {}, t);
    assert.equal(rotated.status, 200);
    const body = await rotated.json();
    assert.notEqual(body.callbackUrl, oldUrl, "rotation must mint a new URL");
    assert.equal(body.id, created.id, "same binding, new secret");

    const oldPath = oldUrl.replace("https://bot.test", "");
    const newPath = body.callbackUrl.replace("https://bot.test", "");

    const oldRes = await fetch(`${t.base}${oldPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", id: "m-old" }),
    });
    assert.equal(oldRes.status, 403, "the old URL must stop matching immediately");
    assert.equal(t.delivered.length, 0, "nothing may be delivered through the retired path");

    const newRes = await fetch(`${t.base}${newPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", id: "m-new" }),
    });
    assert.equal(newRes.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(t.delivered.length, 1, "the new URL delivers on the same binding");
    assert.equal(t.delivered[0].platformMessageId, "m-new");
  } finally {
    await t.close();
  }
});

test("4.1 handshake failure classes are distinct and nothing is saved", async () => {
  const aesKey = crypto.randomBytes(32).toString("base64").replace(/=+$/, "");
  const creds = { corpId: "wx123", corpSecret: "s", agentId: "1", token: "cb-token", encodingAesKey: aesKey };
  const body = (credentials) => ({
    platform: "wecom",
    tenantId: "acme",
    credentials,
    subscriberUrl: "https://acme.test/fd-bot/events",
  });

  const cases = [
    {
      name: "bad-signature",
      credentials: { ...creds, encodingAesKey: "not-a-32-byte-key" },
      fetchImpl: async () => new Response(JSON.stringify({ access_token: "T" }), { status: 200 }),
    },
    {
      name: "unreachable",
      credentials: creds,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:443");
      },
    },
    {
      name: "invalid-credentials",
      credentials: creds,
      fetchImpl: async () => new Response(JSON.stringify({ errcode: 40001, errmsg: "invalid credential" }), { status: 200 }),
    },
  ];

  for (const c of cases) {
    // The real wecom adapter is used: the probe is its verifyCredentials, fed a
    // fake transport so no external platform is required.
    const t = await boot({ adapters: [wecom], fetchImpl: c.fetchImpl });
    try {
      const res = await post(`${t.base}/v1/onboarding`, body(c.credentials), t);
      const out = await res.json();
      assert.equal(res.status, 400, `${c.name}: handshake failure is not a success`);
      assert.equal(out.error, "handshake failed");
      assert.equal(out.failure, c.name);
      assert.ok(out.detail, `${c.name}: the operator needs a reason`);
      assert.equal((await t.store.list()).length, 0, `${c.name}: a failed handshake must not save a binding`);
    } finally {
      await t.close();
    }
  }
});

test("4.1 a passing handshake enables the channel", async () => {
  const aesKey = crypto.randomBytes(32).toString("base64").replace(/=+$/, "");
  const fetchImpl = async () =>
    new Response(JSON.stringify({ errcode: 0, access_token: "T", expires_in: 7200 }), { status: 200 });
  const t = await boot({ adapters: [wecom], fetchImpl });
  try {
    const res = await post(`${t.base}/v1/onboarding`, {
      platform: "wecom",
      tenantId: "acme",
      credentials: { corpId: "wx123", corpSecret: "s", agentId: "1", token: "cb-token", encodingAesKey: aesKey },
      subscriberUrl: "https://acme.test/fd-bot/events",
    }, t);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.platform, "wecom");
    assert.match(body.callbackUrl, /\/v1\/callbacks\/wecom\//);
    assert.equal((await t.store.list({ tenantId: "acme" })).length, 1);
  } finally {
    await t.close();
  }
});

test("4.3 /v1/handshake classifies every failure and saves nothing", async () => {
  const aesKey = crypto.randomBytes(32).toString("base64").replace(/=+$/, "");
  const creds = { corpId: "wx123", corpSecret: "s", agentId: "1", token: "cb-token", encodingAesKey: aesKey };
  const cases = [
    {
      name: "bad-signature",
      credentials: { ...creds, encodingAesKey: "not-a-32-byte-key" },
      fetchImpl: async () => new Response(JSON.stringify({ access_token: "T" }), { status: 200 }),
    },
    {
      name: "unreachable",
      credentials: creds,
      fetchImpl: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:443"); },
    },
    {
      name: "invalid-credentials",
      credentials: creds,
      fetchImpl: async () => new Response(JSON.stringify({ errcode: 40001, errmsg: "invalid credential" }), { status: 200 }),
    },
  ];

  for (const c of cases) {
    const t = await boot({ adapters: [wecom], fetchImpl: c.fetchImpl });
    try {
      const res = await post(`${t.base}/v1/handshake`, { platform: "wecom", credentials: c.credentials }, t);
      const out = await res.json();
      assert.equal(res.status, 400, `${c.name}: a failed probe is not a success`);
      assert.equal(out.error, "handshake failed");
      assert.equal(out.failure, c.name);
      assert.ok(out.detail, `${c.name}: the page needs a reason`);
      assert.equal((await t.store.list()).length, 0, `${c.name}: a probe must never save`);
    } finally {
      await t.close();
    }
  }
});

test("4.3 /v1/handshake is green for a working credential", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ errcode: 0, access_token: "T", expires_in: 7200 }), { status: 200 });
  const t = await boot({ adapters: [wecom], fetchImpl });
  try {
    const aesKey = crypto.randomBytes(32).toString("base64").replace(/=+$/, "");
    const res = await post(
      `${t.base}/v1/handshake`,
      { platform: "wecom", credentials: { corpId: "wx123", corpSecret: "s", agentId: "1", token: "t", encodingAesKey: aesKey } },
      t,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal((await t.store.list()).length, 0);
  } finally {
    await t.close();
  }
});
