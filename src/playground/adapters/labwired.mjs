// LabWired WASM engine adapter contract (§8.2).
//
// The real adapter wraps `labwired-wasm` (WasmSimulator / WasmWorld /
// WasmFlexRuntime) without importing engine internals. This module exports:
//   - assertEngineAdapter / assertEngineSession: contract assertions used by
//     the Simulation pane before it trusts an adapter
//   - createMockLabwiredEngine: deterministic in-memory engine used by contract
//     tests and the scaffold until the real WASM asset is wired

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";

export const ENGINE_ABI = Object.freeze({
  name: "labwired-wasm",
  version: "0.1.0-mock",
  schemaVersion: "1.0",
});

export const ENGINE_SESSION_METHODS = Object.freeze([
  "stepBudget",
  "stepSingle",
  "pause",
  "reset",
  "state",
  "listInputs",
  "setInput",
  "readTrace",
  "readAnalogChannels",
  "drainSerial",
  "inspectMqttFabric",
  "snapshot",
  "restore",
  "dispose",
]);

export const MOCK_CAPABILITIES = Object.freeze({
  analog: true,
  world: false,
  flex: false,
  snapshots: true,
  mqttFabric: false,
  sourceDebug: false,
  maxTraceRate: 60000,
});

export function assertEngineAdapter(adapter) {
  if (!isPlainObject(adapter) && typeof adapter !== "object") {
    throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED, "engine adapter must be an object");
  }
  const { abi } = adapter;
  if (!isPlainObject(abi) || abi.name !== ENGINE_ABI.name || abi.schemaVersion !== ENGINE_ABI.schemaVersion) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED, "engine adapter ABI mismatch", {
      details: { expected: ENGINE_ABI, actual: abi ?? null },
    });
  }
  if (typeof adapter.capabilities !== "function" || typeof adapter.createSession !== "function") {
    throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED, "engine adapter must expose capabilities() and createSession()");
  }
  return adapter;
}

export function assertEngineSession(session) {
  for (const method of ENGINE_SESSION_METHODS) {
    if (typeof session?.[method] !== "function") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED, `engine session is missing "${method}"`);
    }
  }
  return session;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function channelsForNetlist(netlist) {
  const channels = [];
  for (const probe of netlist.probes ?? []) {
    if (probe.kind === "net_voltage") {
      channels.push({ id: probe.id, label: `V(${probe.net})`, unit: "V", kind: "analog", target: probe.net });
    } else if (probe.kind === "gpio_level") {
      channels.push({ id: probe.id, label: `GPIO(${probe.component})`, unit: "logic", kind: "logic", target: probe.component });
    } else {
      channels.push({ id: probe.id, label: `I(${probe.component})`, unit: "A", kind: "analog", target: probe.component });
    }
  }
  return channels;
}

function inputsForNetlist(netlist) {
  return netlist.components
    .filter((c) => c.kind === "switch")
    .map((c) => ({
      channel: c.id,
      kind: "switch",
      unit: "boolean",
      min: 0,
      max: 1,
      value: c.closed ? 1 : 0,
    }));
}

/**
 * Deterministic mock engine. It is NOT a simulator: analog values are a closed
 * form of simulated time so tests can assert byte-stable traces. The reported
 * fidelity gap makes that explicit to the UI.
 */
export function createMockLabwiredEngine({ analogStepNs = 1_000_000, traceCapacity = 200_000 } = {}) {
  const adapter = {
    abi: ENGINE_ABI,
    capabilities() {
      return { ...MOCK_CAPABILITIES };
    },
    async createSession(input) {
      if (!isPlainObject(input)) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "createSession requires an input object");
      }
      const { firmware, netlist, systemManifest, options = {} } = input;
      if (!(firmware instanceof Uint8Array) || firmware.length === 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "firmware must be a non-empty Uint8Array");
      }
      if (!isPlainObject(netlist) || !isPlainObject(netlist.mcu)) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "netlist with mcu section is required");
      }
      if (!isPlainObject(systemManifest)) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "systemManifest is required");
      }
      const clockHz = netlist.mcu.core_clock_hz;
      const maxCyclesPerBudget = Number.isInteger(options.maxCyclesPerBudget)
        ? options.maxCyclesPerBudget
        : Math.max(1, Math.floor(clockHz / 10_000));
      const stepNs = Number.isInteger(options.analogStepNs) && options.analogStepNs > 0 ? options.analogStepNs : analogStepNs;
      const channels = channelsForNetlist(netlist);
      const inputs = inputsForNetlist(netlist);

      let status = "ready";
      let cycles = 0;
      let timeNs = 0;
      let pc = 0;
      let traceSeq = 0;
      const samples = [];
      let inputsState = Object.fromEntries(inputs.map((i) => [i.channel, i.value]));
      let serialQueue = [];
      const snapshots = new Map();
      let snapshotCounter = 0;

      function valueFor(channel, index, atNs) {
        if (channel.kind === "logic") {
          return Math.floor(atNs / 1_000_000) % 2;
        }
        const fingerClosed = Object.entries(inputsState).some(([, v]) => v > 0.5);
        const gain = fingerClosed ? 0.5 : 1;
        const base = channel.unit === "A" ? 0.001 : 1.65;
        const amp = (channel.unit === "A" ? 0.001 : 1.65) * gain;
        return round6(base + amp * Math.sin((2 * Math.PI * atNs) / 1_000_000 + index * 0.25));
      }

      function appendSamples(fromNs, toNs) {
        const first = Math.floor(fromNs / stepNs) + 1;
        const last = Math.floor(toNs / stepNs);
        for (let k = first; k <= last; k += 1) {
          const atNs = k * stepNs;
          traceSeq += 1;
          const values = channels.map((ch, index) => valueFor(ch, index, atNs));
          samples.push({ seq: traceSeq, time_ns: atNs, values });
          if (samples.length > traceCapacity) samples.shift();
        }
      }

      function advanceCycles(count) {
        if (!Number.isInteger(count) || count <= 0) {
          throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "cycle count must be a positive integer");
        }
        const prevNs = timeNs;
        cycles += count;
        pc = (pc + count * 4) >>> 0;
        timeNs = Math.floor((cycles * 1e9) / clockHz);
        appendSamples(prevNs, timeNs);
        return { status, timeNs, cycles, pc, fidelityGaps: session.fidelityGaps };
      }

      const session = {
        fidelityGaps: [
          { code: "MOCK_ANALOG", message: "scaffold mock engine: deterministic closed-form samples, no SPICE solve" },
        ],
        async stepBudget(request = {}) {
          if (status === "disposed") {
            throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "session disposed");
          }
          if (status === "running") status = "ready";
          const requestedCycles = Number.isInteger(request.cycles) ? request.cycles : maxCyclesPerBudget;
          let count = Math.min(requestedCycles, maxCyclesPerBudget);
          if (Number.isInteger(request.durationNs)) {
            const byTime = Math.max(1, Math.floor((request.durationNs * clockHz) / 1e9));
            count = Math.min(count, byTime);
          }
          return advanceCycles(count);
        },
        async stepSingle() {
          if (status === "disposed") throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "session disposed");
          return advanceCycles(1);
        },
        async pause() {
          if (status !== "disposed") status = "paused";
        },
        async reset() {
          cycles = 0;
          timeNs = 0;
          pc = 0;
          traceSeq = 0;
          samples.length = 0;
          status = "ready";
          return { status, timeNs, cycles, pc, fidelityGaps: session.fidelityGaps };
        },
        state() {
          return { status, timeNs, cycles, pc, fidelityGaps: session.fidelityGaps };
        },
        async listInputs() {
          return inputs.map((i) => ({ ...i, value: inputsState[i.channel] }));
        },
        async setInput(input) {
          const channel = inputs.find((i) => i.channel === input?.channel);
          if (!channel) {
            throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown input channel "${input?.channel}"`);
          }
          if (!Number.isFinite(input.value) || input.value < channel.min || input.value > channel.max) {
            throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `value for "${channel.channel}" out of range [${channel.min}, ${channel.max}]`);
          }
          inputsState[channel.channel] = input.value;
        },
        async readTrace(cursor, maxSamples = 1000) {
          const after = samples.filter((s) => s.seq > cursor);
          const batch = after.slice(0, maxSamples);
          return {
            cursor: batch.length > 0 ? batch[batch.length - 1].seq : cursor,
            dropped: Math.max(0, after.length - batch.length),
            samples: batch.map((s) => ({ time_ns: s.time_ns, values: s.values })),
          };
        },
        async readAnalogChannels() {
          return channels;
        },
        async drainSerial() {
          const out = serialQueue;
          serialQueue = [];
          return new TextEncoder().encode(out.join(""));
        },
        async inspectMqttFabric() {
          return [];
        },
        async snapshot(label) {
          snapshotCounter += 1;
          const id = snapshotCounter;
          snapshots.set(id, {
            label,
            cycles,
            timeNs,
            pc,
            status,
            inputsState: { ...inputsState },
            traceSeq,
            sampleCount: samples.length,
          });
          return { id, label };
        },
        async restore(id) {
          const snap = snapshots.get(id);
          if (!snap) {
            throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown snapshot ${id}`);
          }
          cycles = snap.cycles;
          timeNs = snap.timeNs;
          pc = snap.pc;
          status = snap.status;
          inputsState = { ...snap.inputsState };
          traceSeq = snap.traceSeq;
          samples.length = snap.sampleCount;
          return { status, timeNs, cycles, pc, fidelityGaps: session.fidelityGaps };
        },
        async dispose() {
          status = "disposed";
        },
        // Test/diagnostic hooks (not part of the adapter contract).
        _emitSerial(text) {
          serialQueue.push(text);
        },
      };
      return session;
    },
  };
  return adapter;
}
