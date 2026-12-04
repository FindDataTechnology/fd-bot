// Connection lifecycle per binding: one transport instance, started lazily,
// restarted when its credentials change, stopped when the binding is disabled.
//
// Connection state lives in memory on purpose: a long-connection leg reconnects
// itself, and a rebuild after restart is acceptable. That is precisely why the
// long-connection leg is worth having — it has no passive window, so there is no
// "lose this state and the next answer cannot be delivered" table to persist
// (contrast paas `bot_reply_windows`).

import { deliveryKey } from "./acceptance.js";

export function createConnectionManager({ store, registry, acceptance, deliverer, buildEnvelope, tickets, log = console, onChange = null }) {
  const entries = new Map(); // bindingId -> { transport, binding, state, backoffMs, reconnectTimer, stopped }

  const stateOf = (bindingId) => entries.get(bindingId)?.state ?? null;

  // Auto-reconnect backoff, per binding. Starts small (a kick by a newer
  // connection / a blip re-establishes in a second or two) and caps so a
  // persistently-failing leg backs off instead of hammering the platform.
  const RECONNECT_BASE_MS = Number(process.env.FD_BOT_RECONNECT_BASE_MS || 1000);
  const RECONNECT_MAX_MS = Number(process.env.FD_BOT_RECONNECT_MAX_MS || 60000);
  function scheduleReconnect(bindingId, entry, { skipBackoff = false } = {}) {
    if (entry.stopped || entry.reconnectTimer) return;
    const delay = skipBackoff ? RECONNECT_BASE_MS : entry.backoffMs;
    entry.reconnectTimer = setTimeout(async () => {
      entry.reconnectTimer = null;
      // Re-read the binding: it may have been disabled or its creds rotated.
      let fresh;
      try {
        fresh = await store.get(bindingId);
      } catch (err) {
        log.warn(`[conn] reconnect lookup failed for ${bindingId}: ${err.message}`);
        fresh = null;
      }
      if (!fresh || fresh.disabledAt || entry.stopped) {
        entries.delete(bindingId);
        return;
      }
      // Grow the backoff for the NEXT drop; a successful reconnect resets it
      // (the onStateChange connected:true handler clears backoffMs).
      entry.backoffMs = Math.min(entry.backoffMs * 2, RECONNECT_MAX_MS);
      log.info(`[conn] reconnecting ${bindingId} (${fresh.platform}) after drop`);
      try {
        await stopBinding(bindingId);
        await startBinding(fresh);
      } catch (err) {
        log.warn(`[conn] reconnect of ${bindingId} failed: ${err.message}`);
      }
    }, delay);
    entry.reconnectTimer?.unref?.();
  }

  function adopt(binding) {
    const entry = entries.get(binding.id);
    if (entry) return entry;
    const adapter = registry.get(binding.platform);
    if (!adapter) throw new Error(`no adapter for platform "${binding.platform}"`);
    const transport = adapter.createTransport(binding);
    const fresh = { transport, binding, started: false, backoffMs: RECONNECT_BASE_MS, reconnectTimer: null, stopped: false, state: { connected: false, inboundMode: binding.inboundMode, error: null } };
    entries.set(binding.id, fresh);
    return fresh;
  }

  // Inbound handler shared by every transport shape. Long connections call it
  // from their own loop; the callback route calls it directly.
  async function ingest(binding, message) {
    const envelope = buildEnvelope({ bindingId: binding.id, platform: binding.platform, message, tickets });
    const key = message?.platformMessageId ? `${binding.id}:${message.platformMessageId}` : null;

    let accepted;
    try {
      accepted = acceptance.accept({ bindingId: binding.id, key, payload: message });
    } catch (err) {
      // Disk-first: a full/sick store must make the PLATFORM retry, never be
      // swallowed. The caller turns this into a non-2xx for the callback path.
      err.retryable = true;
      throw err;
    }
    if (accepted.duplicate) {
      log.info(`[ingest] duplicate ${key} on binding ${binding.id}; confirmed without re-delivering`);
      return { duplicate: true };
    }
    // Counted here, once, for BOTH inbound shapes: the HTTP callback route and
    // the long-connection transports call this same funnel. A duplicate replay
    // is not traffic.
    void store.bumpInbound?.(binding.id);
    // Deliberately not awaited by callers that must answer the platform fast.
    void deliverer
      .deliver({
        envelope,
        subscriberUrl: binding.subscriberUrl,
        deliveryToken: binding.deliveryToken,
        idempotencyKey: deliveryKey(accepted.record),
      })
      .then((result) => {
        if (result.ok) acceptance.markDone(accepted.record.id);
        else acceptance.markFailed(accepted.record.id, `${result.status} ${result.detail ?? ""}`.trim());
      })
      .catch((err) => acceptance.markFailed(accepted.record.id, err.message));
    acceptance.markDispatched(accepted.record.id);
    return { duplicate: false, recordId: accepted.record.id };
  }

  async function startBinding(binding) {
    const entry = adopt(binding);
    if (entry.started) return entry.state;
    entry.started = true;
    try {
      await entry.transport.start?.(
        (message) => {
          entry.state = { ...entry.state, connected: true };
          return ingest(binding, message).catch((err) =>
            log.warn(`[ingest] binding ${binding.id}: ${err.message}`),
          );
        },
        // The transport owns the truth about its socket. start() returning does
        // NOT mean authenticated — a long-connection leg dials asynchronously and
        // can fail its handshake seconds later. Without this callback the binding
        // reported connected:true while the SDK was answering "websocket mode not
        // enabled" (2026-11-21) — a green light on a dead leg.
        (patch) => {
          entry.state = { ...entry.state, ...patch };
          // A successful (re)connect resets the backoff so the next drop retries
          // fast again.
          if (patch.connected === true) entry.backoffMs = RECONNECT_BASE_MS;
          onChange?.(binding.id, entry.state);
          // Auto-reconnect (2026-11-22): a long-connection leg can drop AFTER a
          // successful start — kicked by a newer connection for the same bot
          // ("server disconnected this connection"), a network blip, or expiry.
          // The SDK does NOT redial on its own, and nothing called reconnect(),
          // so the binding stayed dead until a pod restart (observed: WS down
          // 12+ min, every send failing "WebSocket not connected"). When a
          // state-reporting transport reports a drop, schedule a re-dial with
          // exponential backoff. Guarded so it never storms and never revives a
          // binding an operator disabled.
          if (patch.connected === false && entry.transport.reportsState && !entry.stopped) {
            scheduleReconnect(binding.id, entry);
          }
        },
      );
      // A transport that never reports state (callback-only legs) is reachable
      // through the callback route, which is a different kind of "connected".
      // A transport that DOES report keeps whatever it last said.
      if (!entry.state.connected && entry.state.error === null && !entry.transport.reportsState) {
        entry.state = { connected: true, inboundMode: binding.inboundMode, error: null };
      }
    } catch (err) {
      entry.started = false;
      entry.state = { connected: false, inboundMode: binding.inboundMode, error: err.message };
      log.warn(`[conn] binding ${binding.id} (${binding.platform}) failed to start: ${err.message}`);
    }
    onChange?.(binding.id, entry.state);
    return entry.state;
  }

  async function stopBinding(bindingId) {
    const entry = entries.get(bindingId);
    if (!entry) return;
    // Mark stopped BEFORE transport.stop(): the transport's close callback may
    // fire a disconnected patch synchronously, and we must not schedule a
    // reconnect for a binding we are deliberately stopping.
    entry.stopped = true;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    try {
      await entry.transport.stop?.();
    } catch (err) {
      log.warn(`[conn] binding ${bindingId} stop failed: ${err.message}`);
    }
    entries.delete(bindingId);
    onChange?.(bindingId, null);
  }

  async function startAll() {
    for (const binding of await store.list()) await startBinding(binding);
  }

  async function reconnect(bindingId) {
    await stopBinding(bindingId);
    const binding = await store.get(bindingId);
    if (!binding || binding.disabledAt) return null;
    return startBinding(binding);
  }

  async function stopAll() {
    for (const id of [...entries.keys()]) await stopBinding(id);
  }

  return { stateOf, ingest, startBinding, startAll, stopBinding, stopAll, reconnect, entries };
}
