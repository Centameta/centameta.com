// nixy-edge alignment (§6.4, §10.2, §11): wire-protocol JSON projection,
// endpoint validation, and MQTT topic map.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";

export const WIRE_VERSION = Object.freeze({ telemetry: 1, config: 1, ack: 2 });
export const STALE_THRESHOLD_MS = 5000;
export const MAX_ACK_RECORDS = 16;
export const HEX32 = /^[0-9a-f]{32}$/;
export const TOPIC_PREFIX = /^[A-Za-z0-9._/-]{1,64}$/;

export const SECRET_FIELD_NAMES = Object.freeze([
  "password",
  "passwd",
  "token",
  "secret",
  "apikey",
  "api_key",
  "authorization",
  "credentials",
]);

export function isHex32(value) {
  return typeof value === "string" && HEX32.test(value);
}

export function validateWireMessage(wire) {
  const errors = [];
  const fail = (message) => errors.push({ code: "E_VALIDATION", message });
  if (!isPlainObject(wire)) {
    return { ok: false, errors: [{ code: "E_VALIDATION", message: "wire message must be an object" }] };
  }
  if (!Number.isInteger(wire.wire_version) || ![1, 2].includes(wire.wire_version)) {
    fail("wire_version must be 1 or 2");
  }
  if (!isPlainObject(wire.payload)) {
    fail("payload must be an object");
    return { ok: false, errors };
  }
  const p = wire.payload;
  switch (wire.message) {
    case "Telemetry":
      if (wire.wire_version !== 1) fail("Telemetry requires wire_version 1");
      if (!isHex32(p.node)) fail("Telemetry payload.node must be 32 lowercase hex chars");
      if (!isHex32(p.record)) fail("Telemetry payload.record must be 32 lowercase hex chars");
      if (!Number.isInteger(p.temperature_centi_c)) fail("Telemetry payload.temperature_centi_c must be an integer");
      break;
    case "DesiredConfig":
    case "AppliedConfig":
      if (wire.wire_version !== 1) fail(`${wire.message} requires wire_version 1`);
      if (!isHex32(p.node)) fail(`${wire.message} payload.node must be 32 lowercase hex chars`);
      if (!Number.isInteger(p.revision) || p.revision <= 0) fail(`${wire.message} payload.revision must be a positive integer`);
      if (!Number.isInteger(p.interval_ms) || p.interval_ms <= 0) fail(`${wire.message} payload.interval_ms must be a positive integer`);
      break;
    case "Ack":
      if (wire.wire_version !== WIRE_VERSION.ack) fail("Ack requires wire_version 2");
      if (!isHex32(p.node)) fail("Ack payload.node must be 32 lowercase hex chars");
      if (!Array.isArray(p.records) || p.records.length > MAX_ACK_RECORDS || !p.records.every(isHex32)) {
        fail(`Ack payload.records must be up to ${MAX_ACK_RECORDS} 32-hex record ids`);
      }
      break;
    default:
      fail(`unknown wire message "${wire.message}"`);
  }
  return { ok: errors.length === 0, errors };
}

/** Project a validated wire message into the UI-facing JSON shape (§6.4). */
export function projectWireMessage(wire) {
  const validation = validateWireMessage(wire);
  if (!validation.ok) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "invalid wire message", { details: validation.errors });
  }
  const p = wire.payload;
  switch (wire.message) {
    case "Telemetry":
      return { kind: "Telemetry", nodeId: p.node, recordId: p.record, temperatureCentiC: p.temperature_centi_c };
    case "DesiredConfig":
    case "AppliedConfig":
      return { kind: wire.message, nodeId: p.node, revision: p.revision, intervalMs: p.interval_ms };
    case "Ack":
      return { kind: "Ack", nodeId: p.node, recordIds: [...p.records] };
    default:
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown wire message "${wire.message}"`);
  }
}

export function toWireTelemetry({ nodeId, recordId, temperatureCentiC }) {
  const wire = {
    wire_version: WIRE_VERSION.telemetry,
    message: "Telemetry",
    payload: { node: nodeId, record: recordId, temperature_centi_c: temperatureCentiC },
  };
  const validation = validateWireMessage(wire);
  if (!validation.ok) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "invalid telemetry fields", { details: validation.errors });
  }
  return wire;
}

export function toWireConfig(message, { nodeId, revision, intervalMs }) {
  const wire = {
    wire_version: WIRE_VERSION.config,
    message,
    payload: { node: nodeId, revision, interval_ms: intervalMs },
  };
  const validation = validateWireMessage(wire);
  if (!validation.ok) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "invalid config fields", { details: validation.errors });
  }
  return wire;
}

/** Reject any secret-bearing field name anywhere in an object tree. */
export function findSecretFields(value, path = "") {
  const hits = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => hits.push(...findSecretFields(item, `${path}[${index}]`)));
    return hits;
  }
  if (!isPlainObject(value)) return hits;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (SECRET_FIELD_NAMES.includes(normalized)) {
      hits.push(path ? `${path}.${key}` : key);
    }
    hits.push(...findSecretFields(child, path ? `${path}.${key}` : key));
  }
  return hits;
}

const ENDPOINT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HOST_PATTERN = /^[A-Za-z0-9.:_-]{1,253}$/;

/** Validate a Server endpoint definition (§11.2). */
export function validateEndpoint(endpoint) {
  const errors = [];
  const fail = (code, message, field) => errors.push({ code, message, field });

  if (!isPlainObject(endpoint)) {
    return { ok: false, errors: [{ code: COMMAND_ERROR_CODES.VALIDATION, message: "endpoint must be an object", field: "" }] };
  }
  const secrets = findSecretFields(endpoint);
  if (secrets.length > 0) {
    fail(COMMAND_ERROR_CODES.SECRET_FIELD_REJECTED, `secret-bearing fields are not allowed: ${secrets.join(", ")}`, secrets[0]);
    return { ok: false, errors };
  }
  const allowed = ["id", "transport", "mode", "host", "port", "tls", "topicPrefix", "clientId", "authRef"];
  for (const key of Object.keys(endpoint)) {
    if (!allowed.includes(key)) fail(COMMAND_ERROR_CODES.VALIDATION, `unknown endpoint field "${key}"`, key);
  }
  if (typeof endpoint.id !== "string" || !ENDPOINT_ID.test(endpoint.id)) {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.id must be a lowercase slug", "id");
  }
  if (!["mqtt", "http"].includes(endpoint.transport)) {
    fail(COMMAND_ERROR_CODES.VALIDATION, 'endpoint.transport must be "mqtt" or "http"', "transport");
  }
  if (!["simulated", "external"].includes(endpoint.mode)) {
    fail(COMMAND_ERROR_CODES.VALIDATION, 'endpoint.mode must be "simulated" or "external"', "mode");
  }
  if (typeof endpoint.host !== "string" || !HOST_PATTERN.test(endpoint.host)) {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.host must be a hostname or IP literal", "host");
  }
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.port must be an integer in 1..65535", "port");
  }
  if (typeof endpoint.tls !== "boolean") {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.tls must be a boolean", "tls");
  }
  if (typeof endpoint.topicPrefix !== "string" || !TOPIC_PREFIX.test(endpoint.topicPrefix) || /[#+*]/.test(endpoint.topicPrefix)) {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.topicPrefix must be 1..64 chars without wildcards or whitespace", "topicPrefix");
  }
  if (typeof endpoint.clientId !== "string" || endpoint.clientId.length === 0 || endpoint.clientId.length > 64) {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.clientId must be 1..64 chars", "clientId");
  }
  if (endpoint.authRef !== undefined && endpoint.authRef !== null && typeof endpoint.authRef !== "string") {
    fail(COMMAND_ERROR_CODES.VALIDATION, "endpoint.authRef must be a string reference or null", "authRef");
  }
  if (endpoint.mode === "external" && endpoint.tls !== true && endpoint.host !== "127.0.0.1" && endpoint.host !== "localhost" && endpoint.host !== "::1") {
    fail("E_VALIDATION", "external non-loopback endpoints require tls: true", "tls");
  }
  return { ok: errors.length === 0, errors };
}

export function defaultEndpoint(overrides = {}) {
  return {
    id: "local-mqtt",
    transport: "mqtt",
    mode: "simulated",
    host: "127.0.0.1",
    port: 1883,
    tls: false,
    topicPrefix: "centameta/v1",
    clientId: "playground-server",
    authRef: null,
    ...overrides,
  };
}

/** MQTT topic map (§11.4). */
export function topicFor(prefix, kind, id) {
  if (!TOPIC_PREFIX.test(prefix)) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "invalid topic prefix");
  }
  switch (kind) {
    case "telemetry":
      if (!isHex32(id)) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "telemetry topic requires a 32-hex nodeId");
      return `${prefix}/nodes/${id}/telemetry`;
    case "config.desired":
      if (!isHex32(id)) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "config topic requires a 32-hex nodeId");
      return `${prefix}/nodes/${id}/config/desired`;
    case "config.applied":
      if (!isHex32(id)) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "config topic requires a 32-hex nodeId");
      return `${prefix}/nodes/${id}/config/applied`;
    case "ack":
      if (!isHex32(id)) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "ack topic requires a 32-hex nodeId");
      return `${prefix}/nodes/${id}/ack`;
    case "gateway.telemetry":
      if (typeof id !== "string" || id.length === 0) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "gateway topic requires a gateway id");
      return `${prefix}/gateways/${id}/telemetry`;
    default:
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown topic kind "${kind}"`);
  }
}
