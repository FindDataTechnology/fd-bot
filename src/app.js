// HTTP surface. Four endpoints plus the callback and media faces.
//
// The API's job is to be a thin, honest face over the store, the connections and
// the deliverer. It never re-derives capabilities (registry does), never returns
// a credential (bindings.toPublic does), and never turns a platform verdict into
// a 5xx (failure.js explains why).
import express from "express";
import { toPublic } from "./bindings.js";
import { classifyFailure, describeFailure } from "./failure.js";
import { tokenMatches } from "./ids.js";

export function createApp({ cfg, store, registry, connections, tickets, log = console, fetchImpl = null }) {
  const app = express();
  app.disable("x-powered-by");
  // JSON bodies for our own endpoints. The platform callback face needs the raw
  // body for signature checks, so it is mounted with its own parser below.
  const json = express.json({ limit: "2mb" });

  // ── 调用面准入（authenticate-send-endpoint）────────────────────────────────
  //
  // 「能改投递目的地」（/v1/bindings*）与「能发消息」（/v1/send）必须有凭据。
  // 任何能在集群里起 pod 的东西都能打到 8791，这两个端点裸奔等于「任何 pod
  // 都能以我们的平台身份往任意群发消息」。
  //
  // 两个刻意选择：
  //   · 未配置 token → 503 而不是放行。默认放行的鉴权等于没有鉴权。
  //     也不是拒绝启动——/health 必须能答，否则运维看到的是「整个服务挂了」
  //     而不是「差一个 token」（design D2）。
  //   · 挂在 json 解析器**之前**：body 里是告警正文与 binding 凭据，
  //     先解析再验等于让未鉴权的请求把内容送进内存与日志路径（design D3）。
  const PROTECTED = ["/v1/bindings", "/v1/send"];
  //
  // Two callers are accepted: the deployment key (admin, compatibility window)
  // and a per-tenant token. The tenant token decides scope — a caller can never
  // name someone else's tenant in the body and get it.
  const apiAuth = async (req, res, next) => {
    const expected = String(cfg.apiToken || "");
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
    const given = m ? m[1].trim() : "";
    if (given) {
      if (expected && tokenMatches(given, expected)) {
        req.auth = { role: "admin", tenantId: null };
        return next();
      }
      const tenantId = await store.tenantForToken(given);
      if (tenantId) {
        req.auth = { role: "tenant", tenantId };
        return next();
      }
    }
    if (!expected) {
      return res.status(503).json({
        error: "this endpoint requires FD_BOT_API_TOKEN, which this deployment has not set",
      });
    }
    // 缺失与错误同形（同为 401）：不泄露「token 存在但错」。
    return res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "unauthorized" });
  };

  // A row the caller may see. Cross-tenant access answers exactly like a missing
  // row, so a caller cannot probe for the existence of another tenant's channel.
  const visible = (req, row) => Boolean(req.auth) && (req.auth.role === "admin" || row.tenantId === req.auth.tenantId);

  app.get("/health", (req, res) => {
    res.json({ ok: true, bindings: connections.entries.size });
  });

  // One source of capabilities: the registry, which validates at boot.
  app.get("/v1/platforms", (req, res) => {
    res.json(registry.capabilities());
  });

  app.post("/v1/bindings", apiAuth, json, async (req, res) => {
    const { platform, tenantId, credentials, subscriberUrl, inboundMode, label, deliveryToken } = req.body ?? {};
    // Naming another tenant is indistinguishable from "no such target".
    if (req.auth.role === "tenant" && typeof tenantId === "string" && tenantId.trim() && tenantId.trim() !== req.auth.tenantId) {
      return res.status(404).json({ error: "not found" });
    }
    const adapter = registry.get(String(platform ?? ""));
    if (!adapter) return res.status(400).json({ error: `unknown platform "${platform}"` });
    if (!credentials || typeof credentials !== "object") {
      return res.status(400).json({ error: "credentials object is required" });
    }
    if (!/^https?:\/\//.test(String(subscriberUrl ?? ""))) {
      return res.status(400).json({ error: "subscriberUrl must be an http(s) URL" });
    }
    // Field-shape checks live with the adapter, so a credential that is PRESENT
    // but unusable is refused at save time instead of failing at send time when
    // someone is waiting for an answer.
    const missing = (adapter.credentialFields ?? [])
      .filter((f) => f.required !== false && !String(credentials[f.key] ?? "").trim())
      .map((f) => f.key);
    if (missing.length) return res.status(400).json({ error: `missing credentials: ${missing.join(", ")}` });
    const modes = adapter.inboundModes ?? ["callback"];
    // A push-only leg (inbound:false) still needs a binding — that is how you
    // SEND through it. It simply has no inbound mode, and saying "none"
    // explicitly beats recording a mode the adapter cannot honour.
    const pushOnly = adapter.outbound.inbound === false || modes.length === 0;
    const mode = pushOnly ? "none" : (inboundMode ?? modes[0]);
    if (!pushOnly && !modes.includes(mode)) {
      return res.status(400).json({ error: `inboundMode must be one of ${modes.join(", ")}` });
    }

    const row = await store.create({
      platform: adapter.platform,
      // A tenant token fixes the tenant; an admin key may name one in the body.
      tenantId: req.auth.role === "tenant" ? req.auth.tenantId
        : (typeof tenantId === "string" && tenantId.trim() ? tenantId.trim() : null),
      credentials,
      subscriberUrl: String(subscriberUrl),
      inboundMode: mode,
      label: label ?? null,
      deliveryToken: typeof deliveryToken === "string" && deliveryToken.length >= 16 ? deliveryToken : null,
    });
    const health = await connections.startBinding(row);
    res.status(201).json({ ...toPublic(row, { adapter }), health });
  });

  app.get("/v1/bindings/:id", apiAuth, async (req, res) => {
    const row = await store.get(req.params.id);
    if (!row || row.disabledAt || !visible(req, row)) return res.status(404).json({ error: "not found" });
    const adapter = registry.get(row.platform);
    res.json({
      ...toPublic(row, { adapter }),
      health: connections.stateOf(row.id),
      stats: (await store.statsOf?.(row.id)) ?? null,
    });
  });

  // Retire a binding. Added after a real incident (2026-11-20): a long-connection
  // platform allows ONE live connection per bot, so duplicate bindings actively
  // fight each other — each new connection makes the platform drop the previous
  // one (`disconnected_event`), and there was no way to remove the extras.
  // A binding can never be hard-deleted here: the acceptance queue and the
  // operator's audit both reference it by id.
  app.delete("/v1/bindings/:id", apiAuth, async (req, res) => {
    const row = await store.get(req.params.id);
    if (!row || row.disabledAt || !visible(req, row)) return res.status(404).json({ error: "not found" });
    // Stop the connection BEFORE marking it disabled: a disabled row whose socket
    // is still open would keep receiving messages nobody is allowed to ask about.
    await connections.stopBinding(row.id);
    const ok = await store.disable(row.id);
    if (!ok) return res.status(409).json({ error: "could not disable binding" });
    log.info(`[bindings] ${row.id} (${row.platform}) retired`);
    res.json({ ok: true, id: row.id, platform: row.platform, disabledAt: Date.now() });
  });

  // List active bindings — needed to FIND duplicates, which the incident showed
  // is not something an operator can do from outside.
  app.get("/v1/bindings", apiAuth, async (req, res) => {
    // A tenant token can only ever list its own; an admin key may narrow with
    // ?tenant= but defaults to everything.
    const scope = req.auth.role === "tenant"
      ? { tenantId: req.auth.tenantId }
      : (typeof req.query.tenant === "string" && req.query.tenant ? { tenantId: req.query.tenant } : {});
    const rows = await store.list(scope);
    res.json(
      rows.map((row) => ({
        ...toPublic(row, { adapter: registry.get(row.platform) }),
        health: connections.stateOf(row.id),
      })),
    );
  });

  app.post("/v1/send", apiAuth, json, async (req, res) => {
    const { bindingId, chatKey, text } = req.body ?? {};
    if (!bindingId || !chatKey || typeof text !== "string") {
      return res.status(400).json({ error: "bindingId, chatKey and text are required" });
    }
    const row = await store.get(String(bindingId));
    if (!row || row.disabledAt || !visible(req, row)) return res.status(404).json({ error: "unknown binding" });
    const adapter = registry.get(row.platform);
    if (!adapter) return res.status(409).json({ error: `platform "${row.platform}" has no adapter` });
    if (adapter.outbound.mode === "none") {
      // A declared-dead outbound path is a configuration fact, not a failure to
      // retry. Say so without pretending to have tried.
      return res.status(200).json({
        ok: false,
        failure: "other",
        detail: `platform "${row.platform}" declares outbound.mode "none"`,
      });
    }
    await connections.startBinding(row);
    const transport = connections.entries.get(row.id)?.transport;
    if (!transport?.sendText) {
      return res.status(200).json({ ok: false, failure: "other", detail: "transport has no sendText" });
    }
    try {
      await transport.sendText(chatKey, text);
      await store.recordSend?.(row.id, { ok: true });
      return res.json({ ok: true });
    } catch (err) {
      const failure = classifyFailure(err);
      log.warn(`[send] binding ${row.id} (${row.platform}) failed as ${failure}: ${err.message}`);
      await store.recordSend?.(row.id, { ok: false, error: err.message });
      // A channel that keeps failing is disabled instead of quietly eating
      // every message; the next send says so explicitly.
      const stats = await store.statsOf?.(row.id);
      const limit = Number(process.env.FD_BOT_SEND_FAIL_LIMIT ?? 5);
      if (stats && limit > 0 && stats.consecutiveFail >= limit) {
        await connections.stopBinding(row.id).catch(() => {});
        await store.disable(row.id);
        log.warn(`[send] binding ${row.id} disabled after ${stats.consecutiveFail} consecutive failures`);
        return res.status(409).json({ ok: false, error: "binding disabled", reason: "repeated send failures", failure, detail: describeFailure(failure, err.message), consecutiveFail: stats.consecutiveFail });
      }
      return res.status(200).json({ ok: false, failure, detail: describeFailure(failure, err.message) });
    }
  });

  // Per-tenant traffic counters. Billing still belongs to the caller; this only
  // says how much each channel carried. A tenant token can read only itself.
  app.get("/v1/usage", apiAuth, async (req, res) => {
    const tenantId = req.auth.role === "tenant"
      ? req.auth.tenantId
      : (typeof req.query.tenant === "string" && req.query.tenant ? req.query.tenant : null);
    if (!tenantId) return res.status(400).json({ error: "tenant is required for an admin key" });
    const totals = (await store.statsByTenant?.(tenantId)) ?? { inbound: 0, outbound: 0, outboundFailed: 0, bindings: 0 };
    res.json({ tenantId, ...totals });
  });

  // Short-lived media fetch. The ticket IS the authority: it names one item of
  // one message of one binding. No caller-supplied URL is ever fetched.
  app.get("/v1/media/:ticket", async (req, res) => {
    const claim = tickets.read(req.params.ticket);
    if (!claim) return res.status(410).json({ error: "media ticket expired or invalid" });
    const row = await store.get(claim.bindingId);
    if (!row || row.disabledAt) return res.status(410).json({ error: "binding no longer exists" });
    const transport = connections.entries.get(row.id)?.transport;
    if (!transport?.downloadMedia) return res.status(501).json({ error: "platform has no media path" });
    try {
      const item = await transport.downloadMedia({
        platformMessageId: claim.platformMessageId,
        index: claim.index,
        kind: claim.kind,
      });
      if (!item) return res.status(404).json({ error: "media no longer available" });
      res.setHeader("content-type", item.mime || "application/octet-stream");
      res.setHeader("cache-control", "private, no-store");
      res.send(item.buffer);
    } catch (err) {
      log.warn(`[media] fetch failed for binding ${row.id}: ${err.message}`);
      res.status(502).json({ error: "upstream media fetch failed" });
    }
  });

  // Platform callback faces.
  //
  // TWO shapes, because the platforms do not agree on the method:
  //   POST  every current platform
  //   GET   the WeCom self-built app and the WeChat official account BOTH do
  //         their one-time URL echo-verify as a GET carrying echostr. A POST-only
  //         route cannot complete that handshake at all, and the failure is
  //         invisible until someone configures the callback URL in the console.
  //
  // Raw body preserved (signature schemes need the exact bytes). The same handler
  // runs for both verbs; only `method` is passed through to the parser.
  const callbackHandler = async (req, res) => {
    const adapter = registry.get(req.params.platform);
    if (!adapter) return res.status(404).json({ error: "unknown platform" });
    const binding = await store.findByCallback(adapter.platform, req.params.secret);
    if (!binding) return res.status(403).json({ error: "no binding matches this callback" });
    if (!adapter.parseCallback) return res.status(501).json({ error: "platform has no callback parser" });

    let parsed;
    try {
      parsed = await adapter.parseCallback({
        raw: req.body,
        headers: req.headers,
        query: req.query,
        method: req.method,
        credentials: binding.credentials,
      });
    } catch (err) {
      // Unverifiable input is refused before any content is used or logged.
      log.warn(`[callback] ${adapter.platform} rejected: ${err.message}`);
      return res.status(403).json({ error: "rejected" });
    }
    if (parsed?.handshake) return res.type("text/plain").send(String(parsed.handshake));
    if (!parsed?.message) return res.status(200).send("ok");

    try {
      await connections.ingest(binding, parsed.message);
      // Inbound is counted only after the message is on disk — a callback we
      // asked the platform to retry is not traffic yet.
      await store.bumpInbound?.(binding.id);
    } catch (err) {
      // Persist failed → ask the platform to retry rather than acking a message
      // that is not on disk.
      log.warn(`[callback] ${adapter.platform} acceptance failed, asking the platform to retry: ${err.message}`);
      return res.status(503).json({ error: "temporarily unavailable" });
    }
    res.status(200).send("ok");
  };

  app.post("/v1/callbacks/:platform/:secret", express.raw({ type: "*/*", limit: "2mb" }), callbackHandler);
  app.get("/v1/callbacks/:platform/:secret", callbackHandler);

  return app;
}