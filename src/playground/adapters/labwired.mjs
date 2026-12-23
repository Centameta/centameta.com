// LabWired WASM engine adapter contract (§8.2).
//
// The real adapter wraps `labwired-wasm` (WasmSimulator / WasmWorld /
// WasmFlexRuntime) without importing engine internals. This module exports:
//   - assertEngineAdapter / assertEngineSession: contract assertions used by
//     the Simulation pane before it trusts an adapter
//   - createMockLabwiredEngine: deterministic in-memory engine used by contract
//     tests and the scaffold until the real WASM asset is wired

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";
import { parseYaml } from "../session.mjs";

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

function parseBoardText(board) {
  if (
    !isPlainObject(board) ||
    typeof board.chipYaml !== "string" ||
    board.chipYaml.trim().length === 0 ||
    typeof board.systemYaml !== "string" ||
    board.systemYaml.trim().length === 0
  ) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "board: { chipYaml, systemYaml } is required");
  }
  let chipDescriptor;
  let systemManifest;
  try {
    chipDescriptor = parseYaml(board.chipYaml);
    systemManifest = parseYaml(board.systemYaml);
  } catch (err) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, `board text is not valid YAML: ${err?.message ?? err}`);
  }
  if (!isPlainObject(chipDescriptor) || !isPlainObject(systemManifest)) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "board text must be YAML mappings");
  }
  return { chipDescriptor, systemManifest };
}

/** Channels the mock exposes: config.probes (analog) + board_io logic bindings. */
function channelsForBoardText(systemManifest, model) {
  const channels = [];
  const probes = isPlainObject(model.config?.probes) ? model.config.probes : {};
  for (const [name, expr] of Object.entries(probes)) {
    if (typeof expr !== "string") continue;
    const current = expr.startsWith("i(");
    channels.push({
      id: name,
      label: `${current ? "I" : "V"}(${expr.slice(2, -1)})`,
      unit: current ? "A" : "V",
      kind: "analog",
      target: expr,
    });
  }
  const boardIo = Array.isArray(systemManifest.board_io) ? systemManifest.board_io : [];
  for (const binding of boardIo) {
    if (!isPlainObject(binding) || !["led", "button"].includes(binding.kind)) continue;
    channels.push({
      id: binding.id,
      label: `GPIO(${binding.peripheral}.${binding.pin})`,
      unit: "logic",
      kind: "logic",
      target: `${binding.peripheral}.${binding.pin}`,
    });
  }
  return channels;
}

/**
 * Input channels the mock exposes, from the manifest route maps. `ui.*` routes
 * start at 0; a switch's declared `closed` state is applied with `setInput`
 * before the first step (§7.4).
 */
function inputsForBoardText(model, vdd) {
  const inputs = [];
  const routes = isPlainObject(model.inputs) ? model.inputs : {};
  for (const [name, route] of Object.entries(routes)) {
    if (typeof route !== "string") continue;
    if (route.startsWith("ui.")) {
      inputs.push({ channel: name, kind: "switch", unit: "boolean", min: 0, max: 1, value: 0 });
    } else if (route.startsWith("board.gpio_pad.")) {
      inputs.push({ channel: name, kind: "voltage", unit: "V", min: 0, max: vdd, value: 0 });
    } else if (route.startsWith("board.gpio_driven.")) {
      inputs.push({ channel: name, kind: "boolean", unit: "boolean", min: 0, max: 1, value: 0 });
    }
  }
  return inputs;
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
      const { firmware, board, options = {} } = input;
      if (!(firmware instanceof Uint8Array) || firmware.length === 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "firmware must be a non-empty Uint8Array");
      }
      const { chipDescriptor, systemManifest } = parseBoardText(board);
      const chipClockHz = Number.isFinite(chipDescriptor.cpu_hz) ? chipDescriptor.cpu_hz : null;
      if (!chipClockHz || chipClockHz <= 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "chipYaml must declare a positive cpu_hz");
      }
      // SystemManifest.cpu_hz is LabWired's board-level override for ChipDescriptor::cpu_hz.
      const clockHz = Number.isInteger(systemManifest.cpu_hz) ? systemManifest.cpu_hz : chipClockHz;
      if (!Number.isInteger(clockHz) || clockHz <= 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "board clock must be a positive integer");
      }
      const model = Array.isArray(systemManifest.cosim_models) ? systemManifest.cosim_models[0] : null;
      if (!isPlainObject(model) || model.adapter !== "analog") {
        throw new PlaygroundError(COMMAND_ERROR_CODES.ENGINE, "board systemYaml must declare an `adapter: analog` cosim model");
      }
      const vdd = Number.isFinite(model.config?.vdd) ? model.config.vdd : 3.3;
      const maxCyclesPerBudget = Number.isInteger(options.maxCyclesPerBudget)
        ? options.maxCyclesPerBudget
        : Math.max(1, Math.floor(clockHz / 10_000));
      const stepNs = Number.isInteger(options.analogStepNs) && options.analogStepNs > 0 ? options.analogStepNs : analogStepNs;
      const channels = channelsForBoardText(systemManifest, model);
      const inputs = inputsForBoardText(model, vdd);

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
