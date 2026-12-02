# fd-bot

> **Part of the [Base line (寻数·壹座)](https://www.finddatatech.cloud/products/base)** — The full-featured agent workbench — compose, manage, iterate, and share your AI work on web, desktop, and private deployment.
>
> [English](README.md) · [简体中文](README.zh-CN.md) · [bot.finddatatech.cloud](https://bot.finddatatech.cloud/en/) · [Operations manual](docs/OPERATIONS.md) · [Product page](https://www.finddatatech.cloud/products/base)

The transport layer for external IM (instant messaging) platforms. Built from `openspec/changes/adopt-fd-bot-transport`.

## Boundary (one sentence)

**fd-bot knows "what this platform lets you do"; it does not know "what you want to do with it".**

It holds platform credentials and connections, verifies signatures and decrypts, normalizes native payloads into an envelope, and classifies send results before returning them.
It does **not** do rooms, seats, session ownership, billing, scripts, event whitelists, or business interpretation of message content.

Ownership is declared by the caller with an **opaque** `bindingId`; fd-bot does not parse that identifier's internal structure, nor infer its relationship to users, rooms, or tenants.

## Why this layer exists

See `openspec/changes/adopt-fd-bot-transport/proposal.md`. Three reasons:

1. Protocol code living in cell images → changing one line means walking the image-release chain.
2. Contract, implementation, and capability gate in three places → a new platform's missing declaration goes undetected (`add-mattermost-channel` measured this).
3. Each cell connecting to platforms itself → N long-lived connections, N credential copies, N reconnect state machines.

## Run it

```bash
npm start                        # default :8791
curl -s localhost:8791/health
curl -s localhost:8791/v1/platforms
```

Currently a skeleton: `/health`, `/v1/platforms`, `/v1/bindings` (CRUD and capability), `/v1/send`, the intake queue, and subscriber delivery. Platform adapters land one by one (see tasks 5.x / 7.x).

## Contract

```
POST /v1/bindings      { platform, credentials, subscriberUrl, inboundMode? }
                       → 201 { id, platform, outbound:{mode,inbound}, inboundModes, health }
GET  /v1/bindings/:id  → 200 same as above / 404
GET  /v1/platforms     → 200 [{ platform, outbound, inboundModes }]
POST /v1/send          { bindingId, chatKey, text }
                       → 200 { ok:true }
                       → 200 { ok:false, failure, detail }   ← platform verdict, not a service failure
                       → 404/400  ← service-side errors (unknown binding / missing field)
POST /v1/callbacks/:platform/:secret   ← platform callback entry (verify/decrypt, persist, then respond)
GET  /v1/media/:token                  ← short-lived media fetch (HMAC ticket, TTL 5 minutes)
```

Event envelope (fd-bot → `subscriberUrl`, `Authorization: Bearer <deliveryToken>`):

```json
{
  "platform": "wecom-bot",
  "bindingId": "b_...",
  "chatKey": "wr...",
  "senderId": "zhangsan",
  "senderName": "Zhang San",
  "text": "…",
  "media": [{ "kind": "image", "url": "https://…/v1/media/…", "mime": "image/jpeg" }],
  "platformMessageId": "1234567890",
  "receivedAt": 1732000000000
}
```

A 2xx from the caller means acknowledged; non-2xx or timeout → return to the queue and retry (exponential backoff, marked failed after the cap).

## Adding a platform

An adapter is one module exporting five required fields:

```js
export default {
  platform: "wecom-bot",
  outbound: { mode: "proactive-ip-gated", inbound: true }, // four-value enum, see below
  inboundModes: ["callback", "long-connection"],
  credentialFields: [{ key: "botId", label: "Bot ID" }, { key: "secret", label: "Secret", secret: true }],
  createTransport(binding) {
    return {
      inboundMode: "long-connection",
      async start(onEvent) { /* … */ },
      async stop() { /* … */ },
      async sendText(chatKey, text) { /* … */ },
      async downloadMedia(item) { /* → { buffer, mime, filename } */ },
    };
  },
};
```

`outbound.mode` has four values:

| Value | Meaning |
|---|---|
| `url-keyed` | Credentials in URL/body, no caller IP allowlist — changing egress has no effect |
| `proactive-ip-gated` | Can send proactively, but only from allowlisted IPs |
| `passive-window` | Can only reply within a window opened by a recent inbound message |
| `none` | No outbound path |

**Declaration is not fact.** The capability gate (`npm test`) only guarantees "every platform declared", not "the declaration is true". Each platform, when landed, must run one send on a real egress and write the evidence into the corresponding task in `openspec/changes/adopt-fd-bot-transport/tasks.md`.

A missing or out-of-range `outbound` = **the service does not start** (not a warning). Reason: a platform that can receive but not send, if it fails quietly, becomes a wrong word on a panel that nobody notices.

## Media

The envelope carries a **fetch address**, not bytes. The address is issued by fd-bot (HMAC, bound to bindingId + platformMessageId, TTL 5 minutes, one-time); fetching downloads and decrypts from the platform on demand.

Arbitrary caller-supplied URLs are rejected — the SSRF surface is closed inside the service.

## Tests

```bash
npm test        # node --test test/
```

Per workspace discipline, **execution-class verification runs in CI** (`.github/workflows/test.yml`); locally only static checks.

## Deployment (cheap cluster)

Manifests are **not in this repo** (since 2026-11-20: deploy manifests are centralized in the deploy repo; source repos keep no copies):

```
fd-infra-deploy/all-services/fd-bot/fd-bot.yaml    namespace + PG + Deployment + NodePort 31915
fd-infra-deploy/argocd/app-fd-bot.yaml             ArgoCD Application
```

Create the Secret first (**not committed**):

```bash
kubectl -n fd-bot create secret generic fd-bot-secrets \
  --from-literal=databaseUrl='postgres://...' \
  --from-literal=mediaSecret="$(openssl rand -base64 32)" \
  --from-literal=credentialKey="$(openssl rand -base64 32)"
```

Single replica + `Recreate`: the intake queue lives on a local-path PVC, and two pods would fight over the same directory.
Bindings live in PG (durable); connection state is not persisted — long connections reconnect themselves, and the intake queue replays messages that arrived during the outage.
The pod and PG are pinned to the same worker node (the one with the most disk headroom that day; see the ops ledger for the exact node).

Port 31915 is a **reserved** value in `fd-infra-deploy/PORTS.md`; before applying, redo a full-cluster enumeration + per-node `nc` double-check.

## Tenancy (self-serve-channel-onboarding)

Each binding belongs to exactly one tenant (`fd_bot_bindings.tenant_id`). Callers have two credential kinds:

| Credential | Scope | Use |
|---|---|---|
| `FD_BOT_API_TOKEN` | All tenants | In-deployment emergency/ops, carried via the `x-fd-bot-internal-token` header; the tenant surface (`Authorization: Bearer`) does not accept it |
| Tenant token (`fd_bot_tenant_tokens`) | That tenant only | Normal calls: create/read/delete/send; unauthorized is indistinguishable from "does not exist" |

Tenant tokens store only sha256; plaintext is printed once at issuance:

```bash
FD_BOT_DATABASE_URL=... node scripts/issue-tenant-token.mjs --tenant acme   # issue (overwrites old)
FD_BOT_DATABASE_URL=... node scripts/issue-tenant-token.mjs --tenant acme --revoke
```

Historical bindings without a tenant are **unusable** and will not be guessed into one. Backfill accepts only explicit names:

```bash
FD_BOT_DATABASE_URL=... node scripts/backfill-tenant.mjs --tenant acme --bindings b_1,b_2   # dry-run by default
FD_BOT_DATABASE_URL=... node scripts/backfill-tenant.mjs --tenant acme --bindings b_1,b_2 --apply
```

## Not doing

- No "platform-agnostic unified rich-message model". Unification stops at the envelope.
- No plugin hot-loading: a new platform = release + restart, already an order of magnitude better than shipping images.
- No rooms / seats / billing / scripts — those live in paas.