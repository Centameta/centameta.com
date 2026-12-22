// Inter-pane message bus: envelope validation, typed subscriptions,
// request/response correlation, and stream frames (§6).

import {
  SCHEMA_VERSION,
  ENDPOINT_IDS,
  ENVELOPE_KINDS,
  PlaygroundError,
  COMMAND_ERROR_CODES,
  isPlainObject,
} from "./contracts.mjs";

export const MAX_PAYLOAD_BYTES = 256 * 1024;
export const TYPE_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/;

const encoder = new TextEncoder();

function byteLength(payload) {
  return encoder.encode(JSON.stringify(payload ?? {})).length;
}

/**
 * Validate an envelope against §6.1. Returns {ok, errors}; errors are
 * {code, message, field}.
 */
export function validateEnvelope(message, { maxPayloadBytes = MAX_PAYLOAD_BYTES } = {}) {
  const errors = [];
  const fail = (field, message) => errors.push({ code: "E_VALIDATION", field, message });

  if (!isPlainObject(message)) {
    fail("", "envelope must be an object");
    return { ok: false, errors };
  }
  if (message.schema_version !== SCHEMA_VERSION) {
    fail("schema_version", `schema_version must be "${SCHEMA_VERSION}"`);
  }
  if (!ENVELOPE_KINDS.includes(message.kind)) {
    fail("kind", `kind must be one of ${ENVELOPE_KINDS.join(", ")}`);
  }
  if (typeof message.event_id !== "string" || message.event_id.length === 0) {
    fail("event_id", "event_id must be a non-empty string");
  }
  if (!Number.isInteger(message.seq) || message.seq < 0) {
    fail("seq", "seq must be a non-negative integer");
  }
  if (typeof message.type !== "string" || !TYPE_PATTERN.test(message.type)) {
    fail("type", "type must match <domain>.<entity>.<verb> style");
  }
  if (!ENDPOINT_IDS.includes(message.source)) {
    fail("source", `source must be one of ${ENDPOINT_IDS.join(", ")}`);
  }
  if (!(ENDPOINT_IDS.includes(message.target) || message.target === "*")) {
    fail("target", `target must be one of ${ENDPOINT_IDS.join(", ")} or "*"`);
  }
  if (message.target === "*" && !["event", "stream"].includes(message.kind)) {
    fail("target", 'broadcast target "*" is only allowed for events and streams');
  }
  if (!(message.time_ns === null || message.time_ns === undefined || (Number.isInteger(message.time_ns) && message.time_ns >= 0))) {
    fail("time_ns", "time_ns must be a non-negative integer or null");
  }
  if (message.host_time_ms !== undefined && message.host_time_ms !== null && !Number.isFinite(message.host_time_ms)) {
    fail("host_time_ms", "host_time_ms must be a finite number when present");
  }
  if (["command", "response"].includes(message.kind)) {
    if (typeof message.correlation_id !== "string" || message.correlation_id.length === 0) {
      fail("correlation_id", "correlation_id is required on command/response");
    }
  } else if (message.correlation_id !== undefined && message.correlation_id !== null && typeof message.correlation_id !== "string") {
    fail("correlation_id", "correlation_id must be a string when present");
  }
  if (message.causation_id !== undefined && message.causation_id !== null && typeof message.causation_id !== "string") {
    fail("causation_id", "causation_id must be a string when present");
  }
  if (!isPlainObject(message.payload)) {
    fail("payload", "payload must be an object");
  } else if (byteLength(message.payload) > maxPayloadBytes) {
    fail("payload", `payload exceeds ${maxPayloadBytes} bytes`);
  }
  if (message.kind === "stream") {
    if (typeof message.stream !== "string" || message.stream.length === 0) {
      fail("stream", "stream frames require a stream name");
    }
    if (!Number.isInteger(message.cursor) || message.cursor < 0) {
      fail("cursor", "stream frames require a non-negative integer cursor");
    }
    if (!Number.isInteger(message.dropped) || message.dropped < 0) {
      fail("dropped", "stream frames require a non-negative integer dropped count");
    }
  }
  if (message.idempotency_key !== undefined && message.idempotency_key !== null && typeof message.idempotency_key !== "string") {
    fail("idempotency_key", "idempotency_key must be a string when present");
  }
  return { ok: errors.length === 0, errors };
}

function matchPattern(pattern, type) {
  if (pattern === "*" || pattern === type) return true;
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return false;
}

function responseTypeFor(type) {
  return type.endsWith(".request") ? type.replace(/\.request$/, ".response") : `${type}.response`;
}

export function createBus({ maxPayloadBytes = MAX_PAYLOAD_BYTES, now = () => Date.now() } = {}) {
  let seq = 0;
  let eventCounter = 0;
  let commandCounter = 0;
  const seenEventIds = new Set();
  const handlers = new Map();
  const subscribers = new Set();
  const pending = new Map();
  const errors = [];

  function subscribe(pattern, fn) {
    const entry = { pattern, fn };
    subscribers.add(entry);
    return () => subscribers.delete(entry);
  }

  function subscribeAll(fn) {
    return subscribe("*", fn);
  }

  function register(type, handler) {
    if (handlers.has(type)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `duplicate handler for "${type}"`);
    }
    handlers.set(type, handler);
    return () => handlers.delete(type);
  }

  function deliver(message) {
    for (const entry of [...subscribers]) {
      if (!matchPattern(entry.pattern, message.type)) continue;
      try {
        entry.fn(message);
      } catch (err) {
        errors.push({ phase: "subscriber", type: message.type, error: err });
      }
    }
  }

  function buildEnvelope(partial) {
    const message = {
      schema_version: SCHEMA_VERSION,
      kind: partial.kind,
      event_id: partial.event_id ?? `evt_${String(eventCounter + 1).padStart(6, "0")}`,
      seq: partial.seq ?? seq + 1,
      type: partial.type,
      source: partial.source,
      target: partial.target ?? "*",
      time_ns: partial.time_ns ?? null,
      host_time_ms: partial.host_time_ms ?? now(),
      correlation_id: partial.correlation_id ?? null,
      causation_id: partial.causation_id ?? null,
      payload: partial.payload ?? {},
    };
    if (partial.stream !== undefined) message.stream = partial.stream;
    if (partial.cursor !== undefined) message.cursor = partial.cursor;
    if (partial.dropped !== undefined) message.dropped = partial.dropped;
    if (partial.idempotency_key !== undefined) message.idempotency_key = partial.idempotency_key;
    return message;
  }

  /** Publish an event or stream frame. Commands go through request(). */
  function publish(partial) {
    if (partial.kind === "command") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "commands must use bus.request()");
    }
    if (partial.kind === "response") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "responses are produced by bus.request()");
    }
    const message = buildEnvelope(partial);
    const validation = validateEnvelope(message, { maxPayloadBytes });
    if (!validation.ok) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "invalid envelope", {
        details: { errors: validation.errors },
      });
    }
    if (seenEventIds.has(message.event_id)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `duplicate event_id "${message.event_id}"`);
    }
    seenEventIds.add(message.event_id);
    eventCounter += 1;
    seq = message.seq;
    deliver(message);
    return message;
  }

  async function request(type, payload = {}, options = {}) {
    const {
      source = "shell",
      target,
      timeNs = null,
      causationId = null,
      correlationId,
      idempotencyKey,
    } = options;
    if (!target) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "request() requires a target pane id");
    }
    const cid = correlationId ?? `cmd_${String(commandCounter + 1).padStart(6, "0")}`;
    commandCounter += 1;
    const command = buildEnvelope({
      kind: "command",
      type,
      source,
      target,
      time_ns: timeNs,
      correlation_id: cid,
      causation_id: causationId,
      payload,
      idempotency_key: idempotencyKey,
    });
    const validation = validateEnvelope(command, { maxPayloadBytes });
    if (!validation.ok) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "invalid command envelope", {
        details: { errors: validation.errors },
      });
    }
    if (seenEventIds.has(command.event_id)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `duplicate event_id "${command.event_id}"`);
    }
    seenEventIds.add(command.event_id);
    eventCounter += 1;
    seq = command.seq;

    const handler = handlers.get(type);
    let result;
    let error;
    if (!handler) {
      error = {
        code: COMMAND_ERROR_CODES.UNSUPPORTED_COMMAND,
        message: `no handler registered for "${type}"`,
        retryable: false,
        details: { type },
      };
    } else {
      pending.set(cid, { type, target, startedAt: now() });
      try {
        const value = await handler(command);
        result = isPlainObject(value) ? value : {};
      } catch (err) {
        if (err instanceof PlaygroundError) {
          error = err.toPayload();
        } else {
          error = {
            code: "E_INTERNAL",
            message: err?.message ?? "internal error",
            retryable: false,
            details: { name: err?.name ?? "Error" },
          };
        }
      } finally {
        pending.delete(cid);
      }
    }

    const response = buildEnvelope({
      kind: "response",
      type: responseTypeFor(type),
      source: target,
      target: source,
      time_ns: result?.timeNs ?? command.time_ns,
      correlation_id: cid,
      causation_id: command.event_id,
      payload: error ? { ok: false, error } : { ok: true, payload: result ?? {} },
    });
    response.seq = ++seq;
    seq = response.seq;
    if (seenEventIds.has(response.event_id)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "duplicate response event_id");
    }
    seenEventIds.add(response.event_id);
    eventCounter += 1;
    deliver(response);
    return response;
  }

  return {
    subscribe,
    subscribeAll,
    register,
    publish,
    request,
    errors,
    pendingCount: () => pending.size,
    currentSeq: () => seq,
    validateEnvelope: (message) => validateEnvelope(message, { maxPayloadBytes }),
  };
}
