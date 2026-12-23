// Edge Device Pane controller (§10): virtual peripheral boundary, serial/MQTT
// hooks, desired-vs-applied config, OTA inspection, bounded device logs.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";
import { sha256Hex } from "../hash.mjs";
import { isHex32 } from "../adapters/nixy-edge.mjs";
import { switchInputChannel } from "../board-text.mjs";

export const EDGE_SLICE = Object.freeze({
  nodeId: "01010101010101010101010101010101",
  reportingIntervalMs: 1000,
  inputs: {},
  link: { serial: true, mqtt: true },
  desiredConfig: null,
  appliedConfig: null,
  ota: { channel: "stable", version: null, artifactHash: null, state: "idle", verified: false, error: null },
  logs: [],
  telemetryCount: 0,
  recordCounter: 0,
});

export const OTA_STATES = Object.freeze([
  "idle",
  "available",
  "downloading",
  "verifying",
  "pending_reboot",
  "applied",
  "failed",
]);

export const DEVICE_COMMANDS = Object.freeze(["set_reporting_interval", "set_input", "request_snapshot"]);
export const LOG_LIMIT = 500;
const LOG_MESSAGE_LIMIT = 512;

function clampMessage(message) {
  const text = String(message);
  return text.length > LOG_MESSAGE_LIMIT ? `${text.slice(0, LOG_MESSAGE_LIMIT)}…[truncated]` : text;
}

export function createEdgeDevicePane({ store, bus }) {
  function simTimeNs() {
    return store.read("simulation").timeNs;
  }

  function appendLog(draft, { level = "info", source = "device", message }) {
    draft.logs.push({
      timeNs: simTimeNs(),
      level,
      source,
      message: clampMessage(message),
    });
    if (draft.logs.length > LOG_LIMIT) draft.logs.splice(0, draft.logs.length - LOG_LIMIT);
  }

  function log(entry) {
    store.transaction("edge-device", "edge", (draft) => {
      appendLog(draft, entry);
    });
    bus.publish({
      kind: "event",
      type: "edge.log",
      source: "edge-device",
      target: "*",
      time_ns: simTimeNs(),
      payload: { timeNs: simTimeNs(), level: entry.level ?? "info", source: entry.source ?? "device", message: clampMessage(entry.message) },
    });
  }

  function syncSwitchesFromNetlist(netlist) {
    const switches = (netlist.components ?? []).filter((c) => c.kind === "switch");
    store.transaction("edge-device", "edge", (draft) => {
      const next = {};
      for (const sw of switches) {
        const existing = draft.inputs[sw.id];
        next[sw.id] = {
          channel: sw.id,
          // The engine input name is the manifest's model-local route key (§7.4).
          simChannel: switchInputChannel(sw.id),
          label: sw.id,
          unit: "boolean",
          min: 0,
          max: 1,
          value: existing ? existing.value : sw.closed ? 1 : 0,
        };
      }
      for (const [key, value] of Object.entries(draft.inputs)) {
        if (!(key in next) && value.simChannel === null) next[key] = value;
      }
      draft.inputs = next;
    });
  }

  bus.subscribe("circuit.netlist.changed", () => {
    syncSwitchesFromNetlist(store.read("circuit").netlist);
  });

  async function setInputInternal(channel, value) {
    const edge = store.read("edge");
    const input = edge.inputs[channel];
    if (!input) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown virtual input channel "${channel}"`);
    }
    if (!Number.isFinite(value) || value < input.min || value > input.max) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `value for "${channel}" must be in [${input.min}, ${input.max}]`);
    }
    let applied = false;
    let note = "recorded (simulation idle)";
    if (store.read("simulation").status !== "idle") {
      const response = await bus.request(
        "simulation.set_input.request",
        { channel: input.simChannel ?? channel, value, component: channel },
        { source: "edge-device", target: "simulation" },
      );
      if (!response.payload.ok) {
        const err = response.payload.error;
        throw new PlaygroundError(err.code, err.message, { retryable: err.retryable, details: err.details });
      }
      applied = true;
      note = `forwarded to simulation (${input.simChannel ?? channel}=${value})`;
    }
    store.transaction("edge-device", "edge", (draft) => {
      draft.inputs[channel].value = value;
      appendLog(draft, { level: "info", source: "device", message: `input ${channel}=${value} ${note}` });
    });
    return { channel, value, applied };
  }

  bus.register("edge.set_input.request", async (msg) => {
    const { channel, value } = msg.payload ?? {};
    return setInputInternal(channel, value);
  });

  async function setLink(link, connected) {
    if (!["serial", "mqtt"].includes(link)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, 'link must be "serial" or "mqtt"');
    }
    store.transaction("edge-device", "edge", (draft) => {
      draft.link[link] = Boolean(connected);
      appendLog(draft, { level: "info", source: "network", message: `${link} link ${connected ? "connected" : "disconnected"}` });
    });
    const state = store.read("edge");
    bus.publish({
      kind: "event",
      type: "edge.state.changed",
      source: "edge-device",
      target: "*",
      payload: { nodeId: state.nodeId, link: { ...state.link } },
    });
    return { link, connected: Boolean(connected), linkState: { ...state.link } };
  }

  bus.register("edge.connect.request", async (msg) => setLink(msg.payload?.link ?? "mqtt", true));
  bus.register("edge.disconnect.request", async (msg) => setLink(msg.payload?.link ?? "mqtt", false));

  bus.register("edge.config.desired", async (msg) => {
    const { nodeId, revision, intervalMs } = msg.payload ?? {};
    if (!isHex32(nodeId)) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "config nodeId must be 32 hex chars");
    if (!Number.isInteger(revision) || revision <= 0) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "config revision must be a positive integer");
    if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "config intervalMs must be a positive integer");
    const edge = store.read("edge");
    if (nodeId !== edge.nodeId) {
      log({ level: "warn", source: "config", message: `desired config for foreign node ${nodeId} ignored` });
      return { applied: false, reason: "node_mismatch" };
    }
    const currentRevision = edge.appliedConfig?.revision ?? 0;
    if (revision <= currentRevision) {
      log({ level: "warn", source: "config", message: `stale desired config revision ${revision} <= applied ${currentRevision} ignored` });
      return { applied: false, reason: "stale_revision", appliedRevision: currentRevision };
    }
    const atNs = simTimeNs();
    store.transaction("edge-device", "edge", (draft) => {
      draft.desiredConfig = { nodeId, revision, intervalMs, receivedAtNs: atNs };
      draft.appliedConfig = { nodeId, revision, intervalMs, appliedAtNs: atNs };
      draft.reportingIntervalMs = intervalMs;
      appendLog(draft, { level: "info", source: "config", message: `applied config revision ${revision} interval ${intervalMs} ms` });
    });
    bus.publish({
      kind: "event",
      type: "edge.config.applied",
      source: "edge-device",
      target: "*",
      time_ns: atNs,
      payload: { nodeId, revision, intervalMs },
    });
    return { applied: true, revision, intervalMs };
  });

  function publishTelemetry(temperatureCentiC, { timeNs = simTimeNs() } = {}) {
    if (!Number.isInteger(temperatureCentiC)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "temperatureCentiC must be an integer");
    }
    const edge = store.read("edge");
    const bootPrefix = sha256Hex(`${edge.nodeId}:boot`).slice(0, 16);
    const seq = edge.recordCounter + 1;
    const recordId = `${bootPrefix}${seq.toString(16).padStart(16, "0")}`;
    store.transaction("edge-device", "edge", (draft) => {
      draft.recordCounter = seq;
      draft.telemetryCount += 1;
    });
    bus.publish({
      kind: "event",
      type: "edge.telemetry.publish",
      source: "edge-device",
      target: "*",
      time_ns: timeNs,
      payload: { nodeId: edge.nodeId, recordId, temperatureCentiC, timeNs },
    });
    return { nodeId: edge.nodeId, recordId, temperatureCentiC, timeNs };
  }

  bus.register("edge.command.request", async (msg) => {
    const { command, args = {}, idempotencyKey } = msg.payload ?? {};
    if (!DEVICE_COMMANDS.includes(command)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.UNKNOWN_DEVICE_COMMAND, `device command "${command}" is not allowlisted`);
    }
    if (command === "set_reporting_interval") {
      const intervalMs = args.intervalMs;
      if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "intervalMs must be a positive integer");
      }
      const edge = store.read("edge");
      const revision = (edge.appliedConfig?.revision ?? 0) + 1;
      const result = await bus.request(
        "edge.config.desired",
        { nodeId: edge.nodeId, revision, intervalMs },
        { source: "edge-device", target: "edge-device" },
      );
      if (!result.payload.ok) throw new PlaygroundError(result.payload.error.code, result.payload.error.message);
      return { command, revision, intervalMs, idempotencyKey: idempotencyKey ?? null };
    }
    if (command === "set_input") {
      const result = await setInputInternal(args.channel, args.value);
      return { command, ...result, idempotencyKey: idempotencyKey ?? null };
    }
    const edge = store.read("edge");
    return {
      command,
      snapshot: {
        nodeId: edge.nodeId,
        appliedConfig: edge.appliedConfig,
        reportingIntervalMs: edge.reportingIntervalMs,
        telemetryCount: edge.telemetryCount,
        link: { ...edge.link },
      },
      idempotencyKey: idempotencyKey ?? null,
    };
  });

  bus.register("edge.reset.request", async () => {
    store.transaction("edge-device", "edge", (draft) => {
      draft.desiredConfig = null;
      draft.appliedConfig = null;
      draft.reportingIntervalMs = 1000;
      draft.telemetryCount = 0;
      draft.recordCounter = 0;
      draft.logs = [];
      for (const input of Object.values(draft.inputs)) input.value = 0;
      appendLog(draft, { level: "info", source: "device", message: "device reset" });
    });
    bus.publish({
      kind: "event",
      type: "edge.state.changed",
      source: "edge-device",
      target: "*",
      payload: { nodeId: store.read("edge").nodeId, reason: "reset" },
    });
    return { reset: true, nodeId: store.read("edge").nodeId };
  });

  // Serial hook: UART/console lines become device logs; TEMP=<centiC> lines
  // become nixy-edge Telemetry publications.
  bus.subscribe("simulation.serial.output", (msg) => {
    const text = String(msg.payload?.text ?? "");
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      log({ level: "info", source: "serial", message: line });
      const match = /^TEMP=(-?\d+)$/.exec(line);
      if (match) {
        try {
          publishTelemetry(Number.parseInt(match[1], 10), { timeNs: msg.time_ns ?? simTimeNs() });
        } catch (err) {
          log({ level: "error", source: "serial", message: `telemetry hook rejected TEMP line: ${err.message}` });
        }
      }
    }
  });

  function setOtaState(state, { version = null, artifactHash = null, error = null } = {}) {
    if (!OTA_STATES.includes(state)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `OTA state must be one of ${OTA_STATES.join(", ")}`);
    }
    store.transaction("edge-device", "edge", (draft) => {
      draft.ota = { channel: draft.ota.channel, version, artifactHash, state, verified: false, error };
      appendLog(draft, { level: state === "failed" ? "error" : "info", source: "ota", message: `OTA state -> ${state}${version ? ` (${version})` : ""}` });
    });
    const ota = store.read("edge").ota;
    bus.publish({
      kind: "event",
      type: "edge.ota.state.changed",
      source: "edge-device",
      target: "*",
      payload: { ...ota },
    });
    return { ...ota };
  }

  return {
    id: "edge-device",
    publishTelemetry,
    setOtaState,
    log,
    syncSwitchesFromNetlist,
  };
}
