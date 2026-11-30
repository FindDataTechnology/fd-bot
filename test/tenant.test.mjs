// Tenant ownership of bindings (self-serve-channel-onboarding 1.x).
//
// The property under test is small but load-bearing: a binding remembers whose
// channel it is, and listing can be scoped to one tenant. Everything about
// authentication builds on this being a stored fact rather than an inference
// from the subscriber URL.
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStore, toPublic } from "../src/bindings.js";

const creds = { token: "t-1" };

test("a binding keeps the tenant it was created with", async () => {
  const store = createMemoryStore();
  const row = await store.create({
    platform: "stub",
    tenantId: "acme",
    credentials: creds,
    subscriberUrl: "http://subscriber.invalid/api/bots/events",
    inboundMode: "callback",
  });
  assert.equal(row.tenantId, "acme");
  assert.equal((await store.get(row.id)).tenantId, "acme");
  assert.equal(toPublic(row).tenantId, "acme");
});

test("a binding created without a tenant stays unowned (not guessed)", async () => {
  const store = createMemoryStore();
  const row = await store.create({
    platform: "stub",
    credentials: creds,
    subscriberUrl: "http://subscriber.invalid/api/bots/events",
    inboundMode: "callback",
  });
  assert.equal(row.tenantId, null);
});

test("listing can be scoped to one tenant", async () => {
  const store = createMemoryStore();
  const base = {
    platform: "stub",
    credentials: creds,
    subscriberUrl: "http://subscriber.invalid/api/bots/events",
    inboundMode: "callback",
  };
  await store.create({ ...base, tenantId: "acme" });
  await store.create({ ...base, tenantId: "acme" });
  await store.create({ ...base, tenantId: "globex" });
  await store.create({ ...base });

  assert.equal((await store.list()).length, 4);
  assert.equal((await store.list({ tenantId: "acme" })).length, 2);
  assert.equal((await store.list({ tenantId: "globex" })).length, 1);
  assert.equal((await store.list({ tenantId: "initech" })).length, 0);
});
