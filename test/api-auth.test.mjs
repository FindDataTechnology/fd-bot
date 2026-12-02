// 调用面准入（openspec: authenticate-send-endpoint）。
//
// 每条都走**真实 HTTP**：不注入假鉴权器——那会让「生产没挂上」在测试里看不出来
// （design D5）。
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
const TOKEN = "test-api-token-0123456789";

const stubPlatform = {
  platform: "stub",
  outbound: { mode: "url-keyed", inbound: true },
  inboundModes: ["callback"],
  credentialFields: [{ key: "token", label: "Token", secret: true }],
  createTransport() {
    return { inboundMode: "callback", async start() {}, async stop() {}, async sendText() {} };
  },
};

async function boot({ apiToken = TOKEN } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "fd-bot-auth-"));
  const cfg = {
    dataDir,
    apiToken,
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
  // Tenant surface only accepts a tenant token; boot mints one per test.
  const { token: tenantToken } = await store.issueTenantToken("tenant-a");
  return {
    base,
    app,
    tenantToken,
    async close() {
      await new Promise((r) => server.close(r));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const bearer = (t) => ({ authorization: `Bearer ${t}` });
const post = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

// ── 3.1 无 token → 401，且不回显 body ──────────────────────────────────────

test("no bearer token is rejected, and the body is not echoed", async () => {
  const t = await boot();
  try {
    const res = await post(`${t.base}/v1/send`, { bindingId: "b_x", chatKey: "c", text: "CANARY-SHOULD-NOT-ECHO" });
    assert.equal(res.status, 401);
    const text = await res.text();
    assert.ok(!text.includes("CANARY-SHOULD-NOT-ECHO"), "the body must not be reflected");
  } finally {
    await t.close();
  }
});

// ── 3.2 错 token 与缺失同形 ────────────────────────────────────────────────

test("a wrong token is byte-identical to a missing one", async () => {
  const t = await boot();
  try {
    const missing = await post(`${t.base}/v1/send`, { bindingId: "b", chatKey: "c", text: "x" });
    const wrong = await post(`${t.base}/v1/send`, { bindingId: "b", chatKey: "c", text: "x" }, bearer("nope-nope-nope"));
    assert.equal(wrong.status, 401);
    assert.equal(await missing.text(), await wrong.text(), "refusal must not reveal 'token exists but is wrong'");
  } finally {
    await t.close();
  }
});

// ── 3.3 正确 token → 原行为 ────────────────────────────────────────────────

test("a tenant token reaches the endpoint as before", async () => {
  const t = await boot();
  try {
    const created = await post(`${t.base}/v1/bindings`,
      { platform: "stub", credentials: { token: "t" }, subscriberUrl: "http://x.test/h" }, bearer(t.tenantToken));
    assert.equal(created.status, 201);
    const b = await created.json();
    const sent = await post(`${t.base}/v1/send`, { bindingId: b.id, chatKey: "c", text: "hi" }, bearer(t.tenantToken));
    assert.equal(sent.status, 200);
    assert.deepEqual(await sent.json(), { ok: true });
  } finally {
    await t.close();
  }
});

// ── 3.3b 全局钥不对外：只带部署钥的租户面请求一律被拒 ──────────────────────

test("the deployment key alone is rejected on every tenant-facing route", async () => {
  const t = await boot();
  try {
    const body = { platform: "stub", credentials: { token: "t" }, subscriberUrl: "http://x.test/h" };
    for (const [method, path] of [
      ["POST", "/v1/bindings"],
      ["POST", "/v1/onboarding"],
      ["POST", "/v1/send"],
      ["GET", "/v1/bindings"],
      ["GET", "/v1/usage"],
    ]) {
      const res = await fetch(`${t.base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...bearer(TOKEN) },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 401, `${method} ${path} must not accept the deployment key`);
    }
  } finally {
    await t.close();
  }
});

// ── 3.3c 内部应急路径：部署钥走独立 header 仍然可用 ────────────────────────

test("the internal header carries the deployment key without opening the tenant surface", async () => {
  const t = await boot();
  try {
    // Every binding has an owner now (migration 004), including ops-created ones.
    const body = { platform: "stub", tenantId: "tenant-a", credentials: { token: "t" }, subscriberUrl: "http://x.test/h" };
    const internal = { "x-fd-bot-internal-token": TOKEN };
    const created = await post(`${t.base}/v1/bindings`, body, internal);
    assert.equal(created.status, 201, "ops can still create bindings in an emergency");
    assert.equal((await (await fetch(`${t.base}/v1/bindings`, { headers: internal })).json()).length, 1);

    const wrong = await fetch(`${t.base}/v1/bindings`, { headers: { "x-fd-bot-internal-token": "nope" } });
    assert.equal(wrong.status, 401, "a wrong internal key is refused, not downgraded to tenant auth");
  } finally {
    await t.close();
  }
});

// ── 7.2 每条 binding 都有归属：无 tenant 的创建被拒（不是 500）─────────────

test("an internal create without a tenant is refused, not turned into a 500", async () => {
  const t = await boot();
  try {
    const body = { platform: "stub", credentials: { token: "t" }, subscriberUrl: "http://x.test/h" };
    const res = await post(`${t.base}/v1/bindings`, body, { "x-fd-bot-internal-token": TOKEN });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /tenantId is required/);
  } finally {
    await t.close();
  }
});

// ── 3.4 未配置内部钥 → 503，且 /health 仍 200 ──────────────────────────────

test("an unconfigured deployment key refuses internal calls with 503 and names the variable", async () => {
  const t = await boot({ apiToken: "" });
  try {
    const res = await post(`${t.base}/v1/send`, { bindingId: "b", chatKey: "c", text: "x" },
      { "x-fd-bot-internal-token": "anything" });
    assert.equal(res.status, 503, "never fail open");
    assert.match(await res.text(), /FD_BOT_API_TOKEN/);
    // 反向断言：同一个实例上探针必须照常
    assert.equal((await fetch(`${t.base}/health`)).status, 200);
    // 租户 token 不依赖部署钥，仍可用。
    assert.equal((await fetch(`${t.base}/v1/bindings`, { headers: bearer(t.tenantToken) })).status, 200);
  } finally {
    await t.close();
  }
});

// ── 3.5 四个公开端点不受影响 ───────────────────────────────────────────────

test("public endpoints stay reachable without a bearer", async () => {
  const t = await boot();
  try {
    assert.equal((await fetch(`${t.base}/health`)).status, 200);
    assert.equal((await fetch(`${t.base}/v1/platforms`)).status, 200);
    // 媒体票据：无效票据应 410，与是否带 bearer 无关
    assert.equal((await fetch(`${t.base}/v1/media/bogus.ticket`)).status, 410);
    // 回调：未知 secret 应 403（由 per-binding secret 自证），不是 401
    assert.equal((await post(`${t.base}/v1/callbacks/stub/wrong`, {})).status, 403);
  } finally {
    await t.close();
  }
});

// ── 4.1 结构性闸：受保护前缀下每条路由都挂了 apiAuth ───────────────────────

test("every route under the protected prefixes carries the auth middleware", async () => {
  const t = await boot();
  try {
    // 只读内部字段，不碰 app.router 的 getter（它会抛「deprecated」）。
    const stack = t.app._router && t.app._router.stack;
    assert.ok(Array.isArray(stack), "Express route table unavailable — fail loudly, do not skip");

    const PROTECTED = ["/v1/bindings", "/v1/send"];
    const routes = [];
    for (const layer of stack) {
      const route = layer.route;
      if (!route) continue;
      if (!PROTECTED.some((p) => route.path === p || route.path.startsWith(p + "/") || route.path.startsWith(p))) continue;
      const names = route.stack.map((s) => s.name || "anonymous");
      routes.push({ path: route.path, names });
    }
    assert.ok(routes.length >= 5, `expected at least 5 protected routes, got ${routes.length}`);
    for (const r of routes) {
      // apiAuth 与 json 都是中间件；apiAuth 必须在 json 之前出现。
      const ai = r.names.findIndex((n) => n === "apiAuth");
      assert.ok(ai >= 0, `${r.path} has no apiAuth (stack: ${r.names.join(",")})`);
      const ji = r.names.findIndex((n) => n !== "apiAuth" && n !== "anonymous" && n !== "<anonymous>");
      if (ji >= 0) assert.ok(ai <= ji, `${r.path}: apiAuth must run before the body parser`);
    }
  } finally {
    await t.close();
  }
});
