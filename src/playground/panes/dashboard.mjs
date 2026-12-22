// Dashboard Pane controller (§12): widget definitions/bindings, live telemetry
// buffers, freshness, and bidirectional commands with requested/confirmed state.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";

export const DASHBOARD_SLICE = Object.freeze({
  widgets: [],
  pendingCommands: {},
  lastResults: {},
  freshness: { status: "waiting", lastSampleTimeNs: null },
});

export const WIDGET_KINDS = Object.freeze(["stat", "gauge", "sparkline", "time_series", "table", "log"]);
export const TRANSFORMS = Object.freeze(["identity", "centi_to_c", "bytes_to_kib", "ms_to_s"]);
export const ALLOWED_STREAMS = Object.freeze({
  server: Object.freeze(["telemetry.temperature_centi_c", "telemetry.rate", "server.message", "server.connection"]),
  edge: Object.freeze(["edge.log", "edge.state", "telemetry.temperature_centi_c"]),
});
export const DASHBOARD_COMMANDS = Object.freeze(["edge.set_reporting_interval", "edge.set_input", "server.reconnect"]);

const SAMPLE_LOG_LIMIT = 2000;
const WIDGET_WINDOW = 600;
const WIDGET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const encoder = new TextEncoder();

function applyTransform(transform, value) {
  if (!Number.isFinite(value)) return value;
  switch (transform) {
    case "centi_to_c":
      return value / 100;
    case "bytes_to_kib":
      return value / 1024;
    case "ms_to_s":
      return value / 1000;
    default:
      return value;
  }
}

export function validateWidget(widget) {
  const errors = [];
  const fail = (message) => errors.push({ code: COMMAND_ERROR_CODES.VALIDATION, message });
  if (!isPlainObject(widget)) return { ok: false, errors: [{ code: COMMAND_ERROR_CODES.VALIDATION, message: "widget must be an object" }] };
  if (typeof widget.id !== "string" || !WIDGET_ID.test(widget.id)) fail("widget.id must be a lowercase slug");
  if (!WIDGET_KINDS.includes(widget.kind)) fail(`widget.kind must be one of ${WIDGET_KINDS.join(", ")}`);
  if (typeof widget.title !== "string" || widget.title.length === 0 || widget.title.length > 80) fail("widget.title must be 1..80 chars");
  const binding = widget.binding;
  if (!isPlainObject(binding)) {
    fail("widget.binding is required");
  } else {
    if (!["edge", "server"].includes(binding.source)) fail('binding.source must be "edge" or "server"');
    const streams = ALLOWED_STREAMS[binding.source] ?? [];
    if (!streams.includes(binding.stream)) {
      errors.push({
        code: COMMAND_ERROR_CODES.UNKNOWN_STREAM,
        message: `binding.stream "${binding.stream}" is not declared by source "${binding.source}"`,
      });
    }
    if (binding.transform !== undefined && !TRANSFORMS.includes(binding.transform)) {
      fail(`binding.transform must be one of ${TRANSFORMS.join(", ")}`);
    }
  }
  const layout = widget.layout;
  if (!isPlainObject(layout) || !["x", "y", "w", "h"].every((k) => Number.isInteger(layout[k]) && layout[k] >= 0)) {
    fail("widget.layout requires non-negative integers {x, y, w, h}");
  } else if (layout.w === 0 || layout.h === 0) {
    fail("widget.layout w and h must be positive");
  }
  if (widget.kind === "gauge") {
    if (!isPlainObject(widget.range) || !Number.isFinite(widget.range.min) || !Number.isFinite(widget.range.max) || widget.range.max <= widget.range.min) {
      fail("gauge widgets require range {min, max} with max > min");
    }
  }
  if (widget.thresholds !== undefined && !Array.isArray(widget.thresholds)) fail("widget.thresholds must be an array");
  return { ok: errors.length === 0, errors };
}

export function createDashboardPane({ store, bus, serverPane }) {
  const sampleLog = [];
  let sampleSeq = 0;
  const seenRecords = new Set();

  function simTimeNs() {
    return store.read("simulation").timeNs;
  }

  bus.register("dashboard.widget.update.request", async (msg) => {
    const widget = msg.payload?.widget;
    const validation = validateWidget(widget);
    if (!validation.ok) {
      const first = validation.errors[0];
      throw new PlaygroundError(first.code, first.message, { details: { errors: validation.errors } });
    }
    const normalized = {
      id: widget.id,
      kind: widget.kind,
      title: widget.title,
      binding: {
        source: widget.binding.source,
        stream: widget.binding.stream,
        transform: widget.binding.transform ?? "identity",
        ...(widget.binding.unit !== undefined ? { unit: widget.binding.unit } : {}),
      },
      ...(widget.range ? { range: { min: widget.range.min, max: widget.range.max } } : {}),
      ...(widget.thresholds ? { thresholds: widget.thresholds.map((t) => ({ ...t })) } : {}),
      layout: { x: widget.layout.x, y: widget.layout.y, w: widget.layout.w, h: widget.layout.h },
    };
    store.transaction("dashboard", "dashboard", (draft) => {
      const index = draft.widgets.findIndex((w) => w.id === normalized.id);
      if (index >= 0) draft.widgets[index] = normalized;
      else draft.widgets.push(normalized);
    });
    return { widget: normalized };
  });

  function appendSample(sample) {
    sampleLog.push(sample);
    if (sampleLog.length > SAMPLE_LOG_LIMIT) sampleLog.splice(0, sampleLog.length - SAMPLE_LOG_LIMIT);
  }

  function recordResult({ idempotencyKey, command, target, ok, error = null, extra = {} }) {
    const existing = store.read("dashboard").pendingCommands[idempotencyKey];
    if (existing && existing.status !== "requested") return;
    store.transaction("dashboard", "dashboard", (draft) => {
      const pending = draft.pendingCommands[idempotencyKey];
      if (pending) {
        pending.status = ok ? "confirmed" : "failed";
        pending.confirmedAtNs = simTimeNs();
      }
      draft.lastResults[idempotencyKey] = { ok, command, target, error, atNs: simTimeNs(), ...extra };
    });
    bus.publish({
      kind: "event",
      type: "dashboard.command.result",
      source: "dashboard",
      target: "*",
      time_ns: simTimeNs(),
      payload: { idempotencyKey, ok, ...(error ? { error } : {}), ...extra },
    });
  }

  function confirmPendingRevision(nodeId, revision) {
    const dashboard = store.read("dashboard");
    for (const pending of Object.values(dashboard.pendingCommands)) {
      if (pending.status !== "requested") continue;
      if (pending.command !== "edge.set_reporting_interval") continue;
      if (pending.nodeId !== nodeId) continue;
      if (pending.expectedRevision > revision) continue;
      recordResult({ idempotencyKey: pending.idempotencyKey, command: pending.command, target: pending.target, ok: true });
    }
  }

  bus.register("dashboard.command.request", async (msg) => {
    const { command, target, args = {}, idempotencyKey } = msg.payload ?? {};
    if (!DASHBOARD_COMMANDS.includes(command)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `dashboard command "${command}" is not allowlisted`);
    }
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "idempotencyKey is required");
    }
    const dashboard = store.read("dashboard");
    if (dashboard.pendingCommands[idempotencyKey]) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.RATE_LIMITED, `command "${idempotencyKey}" is already pending`);
    }
    for (const pending of Object.values(dashboard.pendingCommands)) {
      if (pending.status === "requested" && pending.command === command && pending.target === target) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.RATE_LIMITED, `one in-flight "${command}" per target is allowed`);
      }
    }

    const edge = store.read("edge");
    const server = store.read("server");
    const record = (draft, extra = {}) => {
      draft.pendingCommands[idempotencyKey] = {
        idempotencyKey,
        command,
        target,
        status: "requested",
        requestedAtNs: simTimeNs(),
        ...extra,
      };
    };

    if (command === "edge.set_reporting_interval") {
      if (!Number.isInteger(args.intervalMs) || args.intervalMs <= 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "args.intervalMs must be a positive integer");
      }
      if (target !== "server" && target !== "edge-device") {
        throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, 'target for edge.set_reporting_interval must be "server" or "edge-device"');
      }
      const nodeId = args.nodeId ?? edge.nodeId;
      const latest = Math.max(
        server.desiredConfigs[nodeId]?.revision ?? 0,
        server.appliedConfigs[nodeId]?.revision ?? 0,
        edge.appliedConfig?.revision ?? 0,
      );
      const revision = latest + 1;
      store.transaction("dashboard", "dashboard", (draft) => record(draft, { nodeId, expectedRevision: revision }));
      const response = await bus.request(
        "server.http.request",
        { method: "POST", path: "/config", body: { node: nodeId, revision, interval_ms: args.intervalMs } },
        { source: "dashboard", target: "server", idempotencyKey },
      );
      if (!response.payload.ok) {
        const err = response.payload.error;
        recordResult({ idempotencyKey, command, target, ok: false, error: err });
        throw new PlaygroundError(err.code, err.message, { retryable: err.retryable, details: err.details });
      }
      const http = response.payload.payload;
      if (http.status !== 200) {
        const err = { code: COMMAND_ERROR_CODES.VALIDATION, message: `server rejected config: ${http.body?.error ?? http.status}` };
        recordResult({ idempotencyKey, command, target, ok: false, error: err });
        throw new PlaygroundError(err.code, err.message);
      }
      const applied = http.body?.applied;
      let status = "requested";
      if (applied && applied.revision >= revision) {
        recordResult({ idempotencyKey, command, target, ok: true, extra: { revision } });
        status = "confirmed";
      }
      return { idempotencyKey, command, status, revision, nodeId };
    }

    if (command === "edge.set_input") {
      if (target !== "edge-device") {
        throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, 'target for edge.set_input must be "edge-device"');
      }
      store.transaction("dashboard", "dashboard", (draft) => record(draft));
      const response = await bus.request(
        "edge.command.request",
        { command: "set_input", args: { channel: args.channel, value: args.value }, idempotencyKey },
        { source: "dashboard", target: "edge-device" },
      );
      if (!response.payload.ok) {
        const err = response.payload.error;
        recordResult({ idempotencyKey, command, target, ok: false, error: err });
        throw new PlaygroundError(err.code, err.message, { retryable: err.retryable, details: err.details });
      }
      recordResult({ idempotencyKey, command, target, ok: true });
      return { idempotencyKey, command, status: "confirmed", channel: args.channel, value: args.value };
    }

    // server.reconnect
    if (target !== "server") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, 'target for server.reconnect must be "server"');
    }
    store.transaction("dashboard", "dashboard", (draft) => record(draft));
    const response = await bus.request(
      "server.connection.request",
      { endpointId: args.endpointId, action: "reconnect" },
      { source: "dashboard", target: "server" },
    );
    if (!response.payload.ok) {
      const err = response.payload.error;
      recordResult({ idempotencyKey, command, target, ok: false, error: err });
      throw new PlaygroundError(err.code, err.message, { retryable: err.retryable, details: err.details });
    }
    recordResult({ idempotencyKey, command, target, ok: true });
    return { idempotencyKey, command, status: "confirmed", endpointId: args.endpointId };
  });

  bus.subscribe("edge.telemetry.publish", (msg) => {
    const { nodeId, recordId, temperatureCentiC, timeNs } = msg.payload ?? {};
    const key = `${nodeId}:${recordId}`;
    if (recordId && seenRecords.has(key)) return;
    if (recordId) seenRecords.add(key);
    sampleSeq += 1;
    appendSample({
      schema_version: "1.0",
      seq: sampleSeq,
      time_ns: timeNs ?? simTimeNs(),
      source: "edge",
      nodeId,
      metric: "telemetry.temperature_centi_c",
      value: temperatureCentiC,
      unit: "centiC",
      quality: "good",
    });
    store.transaction("dashboard", "dashboard", (draft) => {
      draft.freshness = { status: "live", lastSampleTimeNs: timeNs ?? simTimeNs() };
    });
  });

  bus.subscribe("edge.config.applied", (msg) => {
    const { nodeId, revision } = msg.payload ?? {};
    confirmPendingRevision(nodeId, revision);
  });

  /** Recompute freshness from the Server pane's telemetry status. */
  function refreshFreshness() {
    const status = serverPane ? serverPane.freshness() : store.read("dashboard").freshness.status;
    store.transaction("dashboard", "dashboard", (draft) => {
      draft.freshness.status = status;
    });
    return { ...store.read("dashboard").freshness };
  }

  /** Transformed samples for one widget (controller-local, never persisted). */
  function widgetData(widgetId) {
    const dashboard = store.read("dashboard");
    const widget = dashboard.widgets.find((w) => w.id === widgetId);
    if (!widget) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown widget "${widgetId}"`);
    }
    const metric = widget.binding.stream;
    const samples = sampleLog
      .filter((s) => s.source === widget.binding.source && s.metric === metric)
      .slice(-WIDGET_WINDOW)
      .map((s) => ({ ...s, value: applyTransform(widget.binding.transform, s.value) }));
    const latest = samples.length > 0 ? samples[samples.length - 1] : null;
    const freshness = refreshFreshness();
    const quality = freshness.status === "stale" && latest ? "stale" : latest?.quality ?? null;
    return {
      widgetId,
      kind: widget.kind,
      samples,
      latest: latest ? { ...latest, quality } : null,
      freshness,
    };
  }

  return {
    id: "dashboard",
    refreshFreshness,
    widgetData,
    sampleCount: () => sampleLog.length,
  };
}
