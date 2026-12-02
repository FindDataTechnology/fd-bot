// HTTP surface. Four endpoints plus the callback and media faces.
//
// The API's job is to be a thin, honest face over the store, the connections and
// the deliverer. It never re-derives capabilities (registry does), never returns
// a credential (bindings.toPublic does), and never turns a platform verdict into
// a 5xx (failure.js explains why).
import express from "express";
import { toPublic } from "./bindings.js";
import { classifyFailure, describeFailure, HANDSHAKE_FAILURES } from "./failure.js";
import { tokenMatches } from "./ids.js";

// Which tenant may this caller act for? A tenant token fixes it; an admin key
// may name one. Naming another tenant is indistinguishable from "no such target".
function targetTenant(req, named) {
  const given = typeof named === "string" ? named.trim() : "";
  if (req.auth.role === "tenant") {
    if (given && given !== req.auth.tenantId) return { notFound: true };
    return { tenantId: req.auth.tenantId };
  }
  return { tenantId: given || null };
}

// Validate a create/onboard payload. Create and onboarding share it so the two
// entry points cannot accept different shapes (field checks live with the
// adapter; a credential that is PRESENT but unusable is refused at save time).
function validateInput(registry, { platform, credentials, subscriberUrl, inboundMode }) {
  const adapter = registry.get(String(platform ?? ""));
  if (!adapter) return { status: 400, error: `unknown platform "${platform}"` };
  if (!credentials || typeof credentials !== "object") {
    return { status: 400, error: "credentials object is required" };
  }
  if (!/^https?:\/\//.test(String(subscriberUrl ?? ""))) {
    return { status: 400, error: "subscriberUrl must be an http(s) URL" };
  }
  const missing = (adapter.credentialFields ?? [])
    .filter((f) => f.required !== false && !String(credentials[f.key] ?? "").trim())
    .map((f) => f.key);
  if (missing.length) return { status: 400, error: `missing credentials: ${missing.join(", ")}` };
  const modes = adapter.inboundModes ?? ["callback"];
  // A push-only leg (inbound:false) still needs a binding — that is how you
  // SEND through it. It simply has no inbound mode.
  const pushOnly = adapter.outbound.inbound === false || modes.length === 0;
  const mode = pushOnly ? "none" : (inboundMode ?? modes[0]);
  if (!pushOnly && !modes.includes(mode)) {
    return { status: 400, error: `inboundMode must be one of ${modes.join(", ")}` };
  }
  return { adapter, mode };
}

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
  // Tenant-facing callers MUST present a per-tenant token; the deployment key
  // is NOT accepted here (design D3, spec "全局钥不对外"). It survives only as
  // an internal/emergency credential, carried in a distinct header so a
  // deploy-token-only request on the tenant surface is refused. The tenant
  // token decides scope — a caller can never name someone else's tenant in the
  // body and get it.
  const INTERNAL_HEADER = "x-fd-bot-internal-token";
  const apiAuth = async (req, res, next) => {
    const expected = String(cfg.apiToken || "");
    const internal = String(req.headers[INTERNAL_HEADER] || "").trim();
    if (internal) {
      if (!expected) {
        return res.status(503).json({
          error: "internal calls require FD_BOT_API_TOKEN, which this deployment has not set",
        });
      }
      if (tokenMatches(internal, expected)) {
        req.auth = { role: "admin", tenantId: null };
        return next();
      }
      return res.status(401).json({ error: "unauthorized" });
    }
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
    const given = m ? m[1].trim() : "";
    if (given) {
      const tenantId = await store.tenantForToken(given);
      if (tenantId) {
        req.auth = { role: "tenant", tenantId };
        return next();
      }
    }
    // 缺失与错误同形（同为 401）：不泄露「token 存在但错」。
    return res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "unauthorized" });
  };

  // A row the caller may see. Cross-tenant access answers exactly like a missing
  // row, so a caller cannot probe for the existence of another tenant's channel.
  const visible = (req, row) => Boolean(req.auth) && (req.auth.role === "admin" || row.tenantId === req.auth.tenantId);

  // The customer pastes this into their platform console, so onboarding answers
  // the absolute form when the deployment knows its public base.
  const callbackUrlFor = (row) => {
    const rel = row.callbackSecret ? `/v1/callbacks/${row.platform}/${row.callbackSecret}` : null;
    return rel && cfg.publicBaseUrl ? `${cfg.publicBaseUrl}${rel}` : rel;
  };

  // Handshake BEFORE saving: the adapter's probe really calls the platform with
  // the submitted credential. Classification is the stable half of the
  // contract; vendor prose only travels as detail (see failure.js).
  const runHandshake = async (adapter, credentials) => {
    if (typeof adapter.verifyCredentials !== "function") {
      return { ok: false, failure: "unverified", detail: `platform "${adapter.platform}" has no handshake probe` };
    }
    try {
      await adapter.verifyCredentials({ credentials, fetchImpl });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        failure: HANDSHAKE_FAILURES.includes(err?.failure) ? err.failure : "unreachable",
        detail: String(err?.message ?? err),
      };
    }
  };

  app.get("/health", (req, res) => {
    res.json({ ok: true, bindings: connections.entries.size });
  });

  // One source of capabilities: the registry, which validates at boot.
  app.get("/v1/platforms", (req, res) => {
    res.json(registry.capabilities());
  });

  // Probe-only handshake: lets a caller's onboarding page show an actionable
  // "fix this credential" hint BEFORE anything is saved. Same classification
  // as /v1/onboarding; writes nothing.
  app.post("/v1/handshake", apiAuth, json, async (req, res) => {
    const { platform, credentials } = req.body ?? {};
    const adapter = registry.get(String(platform ?? ""));
    if (!adapter) return res.status(400).json({ error: `unknown platform "${platform}"` });
    if (!credentials || typeof credentials !== "object") {
      return res.status(400).json({ error: "credentials object is required" });
    }
    const missing = (adapter.credentialFields ?? [])
      .filter((f) => f.required !== false && !String(credentials[f.key] ?? "").trim())
      .map((f) => f.key);
    if (missing.length) return res.status(400).json({ error: `missing credentials: ${missing.join(", ")}` });
    const hs = await runHandshake(adapter, credentials);
    if (!hs.ok) return res.status(400).json({ error: "handshake failed", failure: hs.failure, detail: hs.detail });
    res.json({ ok: true });
  });

  app.post("/v1/bindings", apiAuth, json, async (req, res) => {
    const { platform, tenantId, credentials, subscriberUrl, inboundMode, label, deliveryToken } = req.body ?? {};
    const target = targetTenant(req, tenantId);
    if (target.notFound) return res.status(404).json({ error: "not found" });
    // Every binding now has an owner (migration 004): refuse unowned creates
    // here instead of letting the NOT NULL column turn them into a 500.
    if (!target.tenantId) return res.status(400).json({ error: "tenantId is required" });
    const v = validateInput(registry, { platform, credentials, subscriberUrl, inboundMode });
    if (v.error) return res.status(v.status).json({ error: v.error });

    const row = await store.create({
      platform: v.adapter.platform,
      tenantId: target.tenantId,
      credentials,
      subscriberUrl: String(subscriberUrl),
      inboundMode: v.mode,
      label: label ?? null,
      deliveryToken: typeof deliveryToken === "string" && deliveryToken.length >= 16 ? deliveryToken : null,
    });
    const health = await connections.startBinding(row);
    res.status(201).json({ ...toPublic(row, { adapter: v.adapter }), health });
  });

  // Self-serve onboarding: handshake, then create or converge on the tenant's
  // ONE live binding for this platform. Repeat submission keeps the same row and
  // callback URL — re-submitting the page must not mint a second channel or
  // silently break the URL already pasted into the customer's console.
  app.post("/v1/onboarding", apiAuth, json, async (req, res) => {
    const { platform, tenantId, credentials, subscriberUrl, inboundMode, label, deliveryToken } = req.body ?? {};
    const target = targetTenant(req, tenantId);
    if (target.notFound) return res.status(404).json({ error: "not found" });
    if (!target.tenantId) return res.status(400).json({ error: "tenantId is required for onboarding" });
    const v = validateInput(registry, { platform, credentials, subscriberUrl, inboundMode });
    if (v.error) return res.status(v.status).json({ error: v.error });

    const hs = await runHandshake(v.adapter, credentials);
    if (!hs.ok) {
      log.warn(`[onboarding] ${v.adapter.platform} for ${target.tenantId}: ${hs.failure} ${hs.detail}`);
      return res.status(400).json({ error: "handshake failed", failure: hs.failure, detail: hs.detail });
    }

    const existing = await store.findActive({ platform: v.adapter.platform, tenantId: target.tenantId });
    const row = existing
      ? await store.updateCredentials(existing.id, credentials)
      : await store.create({
        platform: v.adapter.platform,
        tenantId: target.tenantId,
        credentials,
        subscriberUrl: String(subscriberUrl),
        inboundMode: v.mode,
        label: label ?? null,
        deliveryToken: typeof deliveryToken === "string" && deliveryToken.length >= 16 ? deliveryToken : null,
      });
    if (!row) return res.status(409).json({ error: "binding changed while onboarding; retry" });
    const health = await connections.startBinding(row);
    res.status(existing ? 200 : 201).json({
      ...toPublic(row, { adapter: v.adapter }),
      callbackUrl: callbackUrlFor(row),
      converged: Boolean(existing),
      health,
    });
  });

  // Rotate the callback path. Immediate by construction: the secret is the
  // lookup key, so the old URL stops matching the moment it is replaced and the
  // new one is live on the same binding (no re-registration on our side).
  app.post("/v1/bindings/:id/rotate-callback", apiAuth, async (req, res) => {
    const row = await store.get(req.params.id);
    if (!row || row.disabledAt || !visible(req, row)) return res.status(404).json({ error: "not found" });
    const rotated = await store.rotateCallback(row.id);
    if (!rotated) return res.status(409).json({ error: "could not rotate callback" });
    log.info(`[bindings] ${row.id} (${row.platform}) callback rotated`);
    res.json({ ...toPublic(rotated, { adapter: registry.get(rotated.platform) }), callbackUrl: callbackUrlFor(rotated) });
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