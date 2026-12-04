// Every delivery path for one inbound message must carry the same
// Idempotency-Key: the live ingest, the in-deliverer retry, and the restart
// replay read back from the persisted acceptance record.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnectionManager } from "../src/connections.js";
import { createMemoryStore } from "../src/bindings.js";
import { createAcceptance, deliveryKey } from "../src/acceptance.js";
import { createDeliverer } from "../src/deliverer.js";
import { createTickets, buildEnvelope } from "../src/envelope.js";

const quiet = { warn() {}, info() {} };
const cfg = { mediaSecret: "test-media-secret-0123456789", mediaTtlMs: 60_000, publicBaseUrl: null };
const idempotencyOf = (init) => init.headers["idempotency-key"];

function tempAcceptance() {
  const dir = mkdtempSync(path.join(tmpdir(), "fd-bot-idem-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("live ingest delivery carries the Idempotency-Key", async () => {
  const tmp = tempAcceptance();
  try {
    const store = createMemoryStore();
    const binding = await store.create({
      platform: "stub",
      credentials: {},
      subscriberUrl: "http://sub.test/hook",
      inboundMode: "callback",
    });
    const acceptance = createAcceptance({ dir: path.join(tmp.dir, "acc") });
    let seen = null;
    let release;
    const delivered = new Promise((r) => (release = r));
    const deliverer = createDeliverer({
      timeoutMs: 200,
      maxAttempts: 1,
      log: quiet,
      fetchImpl: async (_url, init) => {
        seen = init;
        release();
        return new Response("ok", { status: 200 });
      },
    });
    const connections = createConnectionManager({
      store,
      registry: { get() {} },
      acceptance,
      deliverer,
      buildEnvelope,
      tickets: createTickets(cfg),
      log: quiet,
    });

    const message = { platformMessageId: "m1", chatKey: "c1", text: "hi" };
    const { recordId } = await connections.ingest(binding, message);
    await delivered;
    while (acceptance.byId(recordId)?.state !== "done") await new Promise((r) => setImmediate(r));

    assert.equal(idempotencyOf(seen), `${binding.id}:m1`, "live path must send the record key");
  } finally {
    tmp.cleanup();
  }
});

test("a retry resends the same Idempotency-Key", async () => {
  const keys = [];
  const deliverer = createDeliverer({
    timeoutMs: 200,
    maxAttempts: 2,
    log: quiet,
    timers: { setTimeout: (fn) => fn() },
    fetchImpl: async (_url, init) => {
      keys.push(idempotencyOf(init));
      return keys.length === 1 ? new Response("boom", { status: 500 }) : new Response("ok", { status: 200 });
    },
  });
  const r = await deliverer.deliver({
    envelope: {},
    subscriberUrl: "http://sub.test/hook",
    deliveryToken: "t",
    idempotencyKey: "binding-1:m1",
  });
  assert.equal(r.ok, true);
  assert.deepEqual(keys, ["binding-1:m1", "binding-1:m1"], "retry must carry the same key");
});

test("a restart replay reads back the same key from the persisted record", () => {
  const tmp = tempAcceptance();
  try {
    const accDir = path.join(tmp.dir, "acc");
    const first = createAcceptance({ dir: accDir });
    const key = "binding-1:m1";
    const { record } = first.accept({ bindingId: "binding-1", key, payload: { platformMessageId: "m1" } });

    // Restart: a fresh instance loads the record from disk, exactly as the boot
    // replay path does.
    const reloaded = createAcceptance({ dir: accDir }).byId(record.id);
    assert.equal(deliveryKey(reloaded), key, "replay must use the same key as the live path");
  } finally {
    tmp.cleanup();
  }
});
