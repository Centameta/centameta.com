// Server Pane controller (§11): simulated broker/backend, connection controls,
// payload inspector, fleet-server-compatible HTTP mock.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";
import {
  STALE_THRESHOLD_MS,
  defaultEndpoint,
  findSecretFields,
  isHex32,
  projectWireMessage,
  toWireConfig,
  toWireTelemetry,
  topicFor,
  validateEndpoint,
  WIRE_VERSION,
} from "../adapters/nixy-edge.mjs";

export const SERVER_SLICE = Object.freeze({
  endpoints: [],
  connections: {},
  readings: [],
  desiredConfigs: {},
  appliedConfigs: {},
  telemetryStatus: "waiting",
  lastReadingAtMs: null,
  messageLog: [],
  logSeq: 0,
  paused: false,
  dedupeCount: 0,
});

export const SERVER_LIMITS = Object.freeze({
  maxReadings: 500,
  maxMessageLog: 200,
  maxPreviewBytes: 64 * 1024,
  maxPreviewChars: 256,
});

function previewOf(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const safe = text.length > SERVER_LIMITS.maxPreviewChars ? `${text.slice(0, SERVER_LIMITS.maxPreviewChars)}…` : text;
  return { payloadPreview: safe, sizeBytes: new TextEncoder().encode(text).length, truncated: text.length > SERVER_LIMITS.maxPreviewChars };
}

export function createServerPane({ store, bus, now = () => Date.now() }) {
  const seenRecords = new Set();

  function prefixFor(endpointId) {
    const server = store.read("server");
    const endpoint = server.endpoints.find((e) => e.id === endpointId) ?? server.endpoints.find((e) => e.transport === "mqtt") ?? server.endpoints[0];
    return endpoint?.topicPrefix ?? "centameta/v1";
  }

  function freshness() {
    const server = store.read("server");
    if (server.readings.length === 0) return "waiting";
    if (server.lastReadingAtMs === null) return "waiting";
    return now() - server.lastReadingAtMs > STALE_THRESHOLD_MS ? "stale" : "live";
  }

  function appendMessage(draft, entry) {
    draft.logSeq += 1;
    draft.messageLog.push({ seq: draft.logSeq, ...entry });
    if (draft.messageLog.length > SERVER_LIMITS.maxMessageLog) {
      draft.messageLog.splice(0, draft.messageLog.length - SERVER_LIMITS.maxMessageLog);
    }
  }

  bus.register("server.endpoint.configure.request", async (msg) => {
    const endpoint = msg.payload?.endpoint;
    if (!isPlainObject(endpoint)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "endpoint is required");
    }
    const secrets = findSecretFields(endpoint);
    if (secrets.length > 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.SECRET_FIELD_REJECTED, `secret-bearing fields are not allowed: ${secrets.join(", ")}`, {
        details: { fields: secrets },
      });
    }
    const validation = validateEndpoint(endpoint);
    if (!validation.ok) {
      const first = validation.errors[0];
      throw new PlaygroundError(first.code === COMMAND_ERROR_CODES.SECRET_FIELD_REJECTED ? first.code : COMMAND_ERROR_CODES.VALIDATION, first.message, {
        details: { errors: validation.errors },
      });
    }
    const normalized = {
      id: endpoint.id,
      transport: endpoint.transport,
      mode: endpoint.mode,
      host: endpoint.host,
      port: endpoint.port,
      tls: endpoint.tls,
      topicPrefix: endpoint.topicPrefix,
      clientId: endpoint.clientId,
      authRef: endpoint.authRef ?? null,
    };
    store.transaction("server", "server", (draft) => {
      const index = draft.endpoints.findIndex((e) => e.id === normalized.id);
      if (index >= 0) draft.endpoints[index] = normalized;
      else draft.endpoints.push(normalized);
      if (!(normalized.id in draft.connections)) draft.connections[normalized.id] = "disconnected";
      appendMessage(draft, {
        timeNs: store.read("simulation").timeNs,
        direction: "local",
        topic: `endpoint/${normalized.id}`,
        ...previewOf(normalized),
        decoded: normalized,
      });
    });
    return { endpoint: normalized, connection: store.read("server").connections[normalized.id] };
  });

  bus.register("server.connection.request", async (msg) => {
    const { endpointId, action, confirmExternal } = msg.payload ?? {};
    if (!["connect", "disconnect", "reconnect"].includes(action)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, 'action must be "connect" | "disconnect" | "reconnect"');
    }
    const server = store.read("server");
    const endpoint = server.endpoints.find((e) => e.id === endpointId);
    if (!endpoint) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown endpoint "${endpointId}"`);
    }
    let status;
    if (action === "disconnect") {
      status = "disconnected";
    } else if (endpoint.mode === "external" && confirmExternal !== endpoint.id) {
      throw new PlaygroundError(
        COMMAND_ERROR_CODES.EXTERNAL_OPT_IN_REQUIRED,
        "external endpoints require explicit confirmation (confirmExternal === endpoint.id)",
        { details: { endpointId: endpoint.id } },
      );
    } else {
      // Simulated connections are in-memory and deterministic: no sockets open.
      status = "connected";
    }
    store.transaction("server", "server", (draft) => {
      draft.connections[endpointId] = status;
      appendMessage(draft, {
        timeNs: store.read("simulation").timeNs,
        direction: "local",
        topic: `endpoint/${endpointId}/connection`,
        ...previewOf({ action, status }),
        decoded: { action, status },
      });
    });
    bus.publish({
      kind: "event",
      type: "server.connection.changed",
      source: "server",
      target: "*",
      payload: { endpointId, status },
    });
    return { endpointId, status };
  });

  async function publishDesiredConfig({ nodeId, revision, intervalMs }) {
    const wire = toWireConfig("DesiredConfig", { nodeId, revision, intervalMs });
    const decoded = projectWireMessage(wire);
    const response = await bus.request(
      "edge.config.desired",
      { nodeId, revision, intervalMs },
      { source: "server", target: "edge-device" },
    );
    const prefix = prefixFor(null);
    const topic = topicFor(prefix, "config.desired", nodeId);
    store.transaction("server", "server", (draft) => {
      draft.desiredConfigs[nodeId] = {
        nodeId,
        revision,
        intervalMs,
        requestedAtMs: now(),
        wire,
      };
      appendMessage(draft, {
        timeNs: store.read("simulation").timeNs,
        direction: "out",
        topic,
        qos: 1,
        ...previewOf(decoded),
        decoded,
      });
    });
    if (!response.payload.ok) {
      throw new PlaygroundError(response.payload.error.code, response.payload.error.message, {
        details: response.payload.error.details,
      });
    }
    return { desired: decoded, applied: store.read("server").appliedConfigs[nodeId] ?? null };
  }

  bus.register("server.http.request", async (msg) => {
    const { method = "GET", path, body } = msg.payload ?? {};
    const verb = String(method).toUpperCase();
    const timeNs = store.read("simulation").timeNs;
    if (verb === "GET" && path === "/readings") {
      const status = freshness();
      const readings = store.read("server").readings.map((r) => ({
        node: r.nodeId,
        record: r.recordId,
        temperature_centi_c: r.temperatureCentiC,
      }));
      return {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-telemetry-status": status,
        },
        body: readings,
        timeNs,
      };
    }
    if (verb === "POST" && path === "/config") {
      if (!isPlainObject(body)) {
        return { status: 400, headers: { "content-type": "application/json" }, body: { error: "body must be an object" }, timeNs };
      }
      if (!isHex32(body.node)) {
        return { status: 400, headers: { "content-type": "application/json" }, body: { error: "node must be 32 hex chars" }, timeNs };
      }
      if (!Number.isInteger(body.revision) || body.revision <= 0) {
        return { status: 400, headers: { "content-type": "application/json" }, body: { error: "revision must be a positive integer" }, timeNs };
      }
      if (!Number.isInteger(body.interval_ms) || body.interval_ms <= 0) {
        return { status: 400, headers: { "content-type": "application/json" }, body: { error: "interval_ms must be a positive integer" }, timeNs };
      }
      const result = await publishDesiredConfig({
        nodeId: body.node,
        revision: body.revision,
        intervalMs: body.interval_ms,
      });
      return { status: 200, headers: { "content-type": "application/json" }, body: result, timeNs };
    }
    if (verb === "GET" && path === "/config") {
      const applied = Object.values(store.read("server").appliedConfigs).map((c) => ({
        node: c.nodeId,
        revision: c.revision,
        interval_ms: c.intervalMs,
      }));
      return { status: 200, headers: { "content-type": "application/json" }, body: applied, timeNs };
    }
    return { status: 404, headers: { "content-type": "application/json" }, body: { error: "not_found" }, timeNs };
  });

  // Telemetry ingest from the Edge Device (dedupe on (nodeId, recordId)).
  bus.subscribe("edge.telemetry.publish", (msg) => {
    const { nodeId, recordId, temperatureCentiC, timeNs } = msg.payload ?? {};
    const key = `${nodeId}:${recordId}`;
    const duplicate = seenRecords.has(key);
    let wire;
    let decoded;
    try {
      wire = toWireTelemetry({ nodeId, recordId, temperatureCentiC });
      decoded = projectWireMessage(wire);
    } catch (err) {
      store.transaction("server", "server", (draft) => {
        appendMessage(draft, {
          timeNs: timeNs ?? 0,
          direction: "in",
          topic: "invalid/telemetry",
          qos: 1,
          ...previewOf({ error: err.message }),
          duplicate: false,
        });
      });
      return;
    }
    const prefix = prefixFor(null);
    const topic = topicFor(prefix, "telemetry", nodeId);
    const receivedAtMs = now();
    store.transaction("server", "server", (draft) => {
      if (duplicate) {
        draft.dedupeCount += 1;
      } else {
        seenRecords.add(key);
        draft.readings.push({ nodeId, recordId, temperatureCentiC, timeNs, receivedAtMs });
        if (draft.readings.length > SERVER_LIMITS.maxReadings) {
          draft.readings.splice(0, draft.readings.length - SERVER_LIMITS.maxReadings);
        }
        draft.telemetryStatus = "live";
        draft.lastReadingAtMs = receivedAtMs;
      }
      appendMessage(draft, {
        timeNs: timeNs ?? 0,
        direction: "in",
        topic,
        qos: 1,
        duplicate,
        ...previewOf(decoded),
        decoded,
      });
    });
  });

  bus.subscribe("edge.config.applied", (msg) => {
    const { nodeId, revision, intervalMs } = msg.payload ?? {};
    const wire = toWireConfig("AppliedConfig", { nodeId, revision, intervalMs });
    const decoded = projectWireMessage(wire);
    const prefix = prefixFor(null);
    const topic = topicFor(prefix, "config.applied", nodeId);
    store.transaction("server", "server", (draft) => {
      draft.appliedConfigs[nodeId] = { nodeId, revision, intervalMs, appliedAtMs: now() };
      appendMessage(draft, {
        timeNs: store.read("simulation").timeNs,
        direction: "in",
        topic,
        qos: 1,
        ...previewOf(decoded),
        decoded,
      });
    });
  });

  function configureDefaultEndpoints() {
    const endpoint = defaultEndpoint();
    store.transaction("server", "server", (draft) => {
      if (draft.endpoints.length === 0) {
        draft.endpoints.push(endpoint);
        draft.connections[endpoint.id] = "disconnected";
      }
    });
  }

  function clearLog() {
    store.transaction("server", "server", (draft) => {
      draft.messageLog = [];
    });
    return { cleared: true };
  }

  function setPaused(paused) {
    store.transaction("server", "server", (draft) => {
      draft.paused = Boolean(paused);
    });
    return { paused: store.read("server").paused };
  }

  /** Explicit simulated-network reset (§13.4); separate from simulation reset. */
  function resetNetwork() {
    seenRecords.clear();
    store.transaction("server", "server", (draft) => {
      draft.readings = [];
      draft.desiredConfigs = {};
      draft.appliedConfigs = {};
      draft.telemetryStatus = "waiting";
      draft.lastReadingAtMs = null;
      draft.messageLog = [];
      draft.logSeq = 0;
      draft.dedupeCount = 0;
    });
    return { reset: true };
  }

  configureDefaultEndpoints();

  return {
    id: "server",
    freshness,
    publishDesiredConfig,
    clearLog,
    setPaused,
    resetNetwork,
    wireVersion: WIRE_VERSION,
  };
}
