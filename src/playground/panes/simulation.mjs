// Simulation Pane controller (§8): engine session lifecycle, transport
// controls, simulated clock authority, trace/serial streams.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";
import { parseYaml } from "../session.mjs";
import { switchInputChannel } from "../board-text.mjs";
import { assertEngineAdapter, assertEngineSession } from "../adapters/labwired.mjs";

export const SIMULATION_SLICE = Object.freeze({
  status: "idle",
  timeNs: 0,
  cycles: 0,
  pc: 0,
  clockHz: 0,
  artifactHash: null,
  artifact: null,
  netlistRevision: null,
  netlistStale: false,
  channels: [],
  traceCursor: 0,
  droppedSamples: 0,
  serialCursor: 0,
  fidelityGaps: [],
  capabilities: null,
  engineAbi: null,
  lastError: null,
});

const TRACE_BATCH_SAMPLES = 1000;
const JOURNAL_LIMIT = 2000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

function hexOf(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export function createSimulationPane({ store, bus, adapter }) {
  const engine = assertEngineAdapter(adapter);
  let session = null;
  let artifactBytes = null;
  let loadedBoard = null;
  let loadOptions = {};
  const journal = [];
  let disposed = false;

  function stateEvent(reason) {
    const sim = store.read("simulation");
    bus.publish({
      kind: "event",
      type: "simulation.state.changed",
      source: "simulation",
      target: "*",
      time_ns: sim.timeNs,
      payload: {
        status: sim.status,
        timeNs: sim.timeNs,
        cycles: sim.cycles,
        reason,
        artifactHash: sim.artifactHash,
        fidelityGaps: sim.fidelityGaps,
      },
    });
    return sim;
  }

  function persistEngineState(engineState, extra = {}) {
    store.transaction("simulation", "simulation", (draft) => {
      draft.status = extra.status ?? engineState.status;
      draft.timeNs = engineState.timeNs;
      draft.cycles = engineState.cycles;
      draft.pc = engineState.pc;
      draft.fidelityGaps = engineState.fidelityGaps ?? draft.fidelityGaps;
      if (extra.clockHz !== undefined) draft.clockHz = extra.clockHz;
      if (extra.artifactHash !== undefined) draft.artifactHash = extra.artifactHash;
      if (extra.artifact !== undefined) draft.artifact = extra.artifact;
      if (extra.netlistRevision !== undefined) draft.netlistRevision = extra.netlistRevision;
      if (extra.netlistStale !== undefined) draft.netlistStale = extra.netlistStale;
      if (extra.channels !== undefined) draft.channels = extra.channels;
      if (extra.capabilities !== undefined) draft.capabilities = extra.capabilities;
      if (extra.engineAbi !== undefined) draft.engineAbi = extra.engineAbi;
      if (extra.lastError !== undefined) draft.lastError = extra.lastError;
      if (extra.resetCursor) {
        draft.traceCursor = 0;
        draft.droppedSamples = 0;
        draft.serialCursor = 0;
      }
    });
  }

  async function flushTrace() {
    if (!session) return;
    const cursor = store.read("simulation").traceCursor;
    const batch = await session.readTrace(cursor, TRACE_BATCH_SAMPLES);
    if (!batch || batch.samples.length === 0) return;
    const channels = store.read("simulation").channels;
    const lastTimeNs = batch.samples[batch.samples.length - 1].time_ns;
    bus.publish({
      kind: "stream",
      type: "simulation.trace",
      stream: "simulation.trace",
      source: "simulation",
      target: "*",
      time_ns: lastTimeNs,
      cursor: batch.cursor,
      dropped: batch.dropped ?? 0,
      payload: { channels, samples: batch.samples },
    });
    store.transaction("simulation", "simulation", (draft) => {
      draft.traceCursor = batch.cursor;
      draft.droppedSamples += batch.dropped ?? 0;
    });
  }

  async function flushSerial() {
    if (!session) return;
    const bytes = await session.drainSerial();
    if (!bytes || bytes.length === 0) return;
    const cursor = store.read("simulation").serialCursor + 1;
    const text = decoder.decode(bytes);
    bus.publish({
      kind: "event",
      type: "simulation.serial.output",
      source: "simulation",
      target: "*",
      time_ns: store.read("simulation").timeNs,
      payload: { bytes: Array.from(bytes), text, cursor },
    });
    store.transaction("simulation", "simulation", (draft) => {
      draft.serialCursor = cursor;
    });
  }

  async function advanceBudget({ cycles, durationNs } = {}) {
    const engineState = await session.stepBudget({ cycles, durationNs });
    persistEngineState(engineState, { status: store.read("simulation").status });
    await flushTrace();
    await flushSerial();
    return engineState;
  }

  /**
   * `ui.*` routes start at 0, so a switch the netlist declares `closed` is
   * applied with `setInput` before the first step (§7.4). Board text carries no
   * initial switch state; the circuit store is the source for the declared value.
   */
  async function seedSwitchInputs(target) {
    const switches = (store.read("circuit").netlist.components ?? []).filter((c) => c.kind === "switch" && c.closed);
    if (switches.length === 0) return;
    const channels = new Set((await target.listInputs()).map((input) => input.channel));
    for (const sw of switches) {
      const channel = switchInputChannel(sw.id);
      if (channels.has(channel)) await target.setInput({ channel, value: 1, component: sw.id });
    }
  }

  async function loadSession(payload) {
    const { artifact, board, options = {} } = payload;
    if (!artifact || typeof artifact !== "object") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "simulation.load requires an artifact");
    }
    if (!["elf", "bin", "hex"].includes(artifact.kind)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unsupported artifact kind "${artifact.kind}"`);
    }
    if (!(artifact.bytes instanceof Uint8Array) || artifact.bytes.length === 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "artifact.bytes must be a non-empty Uint8Array");
    }
    if (typeof artifact.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(artifact.sha256)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "artifact.sha256 must be 64 lowercase hex chars");
    }
    if (
      !isPlainObject(board) ||
      typeof board.chipYaml !== "string" ||
      board.chipYaml.trim().length === 0 ||
      typeof board.systemYaml !== "string" ||
      board.systemYaml.trim().length === 0
    ) {
      throw new PlaygroundError(
        COMMAND_ERROR_CODES.VALIDATION,
        "simulation.load requires board: { chipYaml, systemYaml } (LabWired board text)",
      );
    }

    // Parse the board text up front: malformed YAML is a load error, not an
    // engine surprise. `parseYaml` throws PlaygroundError(E_VALIDATION).
    const chipDescriptor = parseYaml(board.chipYaml);
    const systemManifest = parseYaml(board.systemYaml);
    if (!isPlainObject(chipDescriptor) || !isPlainObject(systemManifest)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "board text must be YAML mappings");
    }
    const boardChip = systemManifest.chip;
    if (typeof boardChip !== "string" || boardChip.length === 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "board systemYaml must declare chip");
    }
    if (artifact.target !== undefined && artifact.target !== boardChip) {
      throw new PlaygroundError(
        COMMAND_ERROR_CODES.ARTIFACT_TARGET_MISMATCH,
        `artifact targets "${artifact.target}" but board chip is "${boardChip}"`,
        { details: { artifactTarget: artifact.target, boardChip } },
      );
    }

    // Board clock: SystemManifest.cpu_hz overrides ChipDescriptor::cpu_hz.
    const clockHz = Number.isInteger(systemManifest.cpu_hz)
      ? systemManifest.cpu_hz
      : Number.isFinite(chipDescriptor.cpu_hz)
        ? chipDescriptor.cpu_hz
        : 0;

    const nextSession = await engine.createSession({
      firmware: artifact.bytes,
      board: { chipYaml: board.chipYaml, systemYaml: board.systemYaml },
      options: { maxCyclesPerBudget: options.maxCyclesPerBudget ?? 8400, analogStepNs: options.analogStepNs },
    });
    assertEngineSession(nextSession);
    await seedSwitchInputs(nextSession);

    const previous = session;
    session = nextSession;
    artifactBytes = artifact.bytes;
    loadedBoard = { chipYaml: board.chipYaml, systemYaml: board.systemYaml };
    loadOptions = { ...options };
    if (previous) {
      try {
        await previous.dispose();
      } catch {
        // Best-effort disposal of the replaced session.
      }
    }

    const engineState = session.state();
    const channels = await session.readAnalogChannels();
    const circuitRevision = store.read("circuit").netlistRevision;
    persistEngineState(engineState, {
      status: "ready",
      clockHz,
      artifactHash: artifact.sha256,
      artifact: {
        kind: artifact.kind,
        sha256: artifact.sha256,
        sizeBytes: artifact.bytes.length,
        target: artifact.target ?? boardChip,
      },
      netlistRevision: circuitRevision,
      netlistStale: false,
      channels,
      capabilities: engine.capabilities(),
      engineAbi: engine.abi,
      lastError: null,
      resetCursor: true,
    });
    stateEvent("load");
    return {
      status: "ready",
      timeNs: 0,
      cycles: 0,
      artifactHash: artifact.sha256,
      netlistRevision: circuitRevision,
      channels: channels.map((c) => c.id),
    };
  }

  bus.register("simulation.load.request", async (msg) => {
    try {
      return await loadSession(msg.payload);
    } catch (err) {
      store.transaction("simulation", "simulation", (draft) => {
        draft.lastError = err instanceof PlaygroundError ? err.toPayload() : { code: "E_ENGINE", message: String(err?.message ?? err) };
        if (!session) draft.status = "failed";
      });
      if (!session) stateEvent("load-failed");
      throw err;
    }
  });

  bus.register("simulation.run.request", async (msg) => {
    const sim = store.read("simulation");
    if (!session) throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "no loaded session; load an artifact first");
    if (!["ready", "paused"].includes(sim.status)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, `cannot run from status "${sim.status}"`);
    }
    store.transaction("simulation", "simulation", (draft) => {
      draft.status = "running";
      draft.lastError = null;
    });
    stateEvent("run");
    const engineState = await advanceBudget({ cycles: msg.payload?.maxCycles, durationNs: msg.payload?.budgetNs });
    stateEvent("budget");
    return { status: store.read("simulation").status, timeNs: engineState.timeNs, cycles: engineState.cycles };
  });

  bus.register("simulation.pause.request", async () => {
    const sim = store.read("simulation");
    if (!session) throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "no loaded session");
    if (sim.status !== "running") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, `cannot pause from status "${sim.status}"`);
    }
    await session.pause();
    const engineState = session.state();
    persistEngineState(engineState, { status: "paused" });
    stateEvent("pause");
    return { status: "paused", timeNs: engineState.timeNs, cycles: engineState.cycles };
  });

  bus.register("simulation.step.request", async (msg) => {
    const sim = store.read("simulation");
    if (!session) throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "no loaded session");
    if (!["ready", "paused"].includes(sim.status)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, `cannot step from status "${sim.status}"`);
    }
    const { mode = "instruction", count } = msg.payload ?? {};
    let engineState;
    if (mode === "instruction") {
      engineState = await session.stepSingle();
    } else if (mode === "source_line") {
      if (!sim.capabilities?.sourceDebug) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED, "engine build has no source-debug stepping");
      }
      engineState = await session.stepSingle();
    } else if (mode === "cycles") {
      if (!Number.isInteger(count) || count <= 0) {
        throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "step mode=cycles requires a positive integer count");
      }
      engineState = await session.stepBudget({ cycles: count });
    } else {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown step mode "${mode}"`);
    }
    persistEngineState(engineState, { status: sim.status });
    await flushTrace();
    await flushSerial();
    stateEvent("step");
    return { status: store.read("simulation").status, timeNs: engineState.timeNs, cycles: engineState.cycles };
  });

  bus.register("simulation.reset.request", async () => {
    if (!session || !artifactBytes || !loadedBoard) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "nothing to reset; no loaded session");
    }
    try {
      await session.dispose();
      const nextSession = await engine.createSession({
        firmware: artifactBytes,
        board: loadedBoard,
        options: { maxCyclesPerBudget: loadOptions.maxCyclesPerBudget ?? 8400, analogStepNs: loadOptions.analogStepNs },
      });
      assertEngineSession(nextSession);
      await seedSwitchInputs(nextSession);
      session = nextSession;
      const engineState = session.state();
      persistEngineState(engineState, {
        status: "ready",
        lastError: null,
        netlistRevision: store.read("circuit").netlistRevision,
        netlistStale: false,
        resetCursor: true,
      });
      stateEvent("reset");
      return { status: "ready", timeNs: engineState.timeNs, cycles: engineState.cycles };
    } catch (err) {
      session = null;
      const payload = err instanceof PlaygroundError ? err.toPayload() : { code: "E_ENGINE", message: String(err?.message ?? err) };
      store.transaction("simulation", "simulation", (draft) => {
        draft.status = "failed";
        draft.lastError = payload;
      });
      stateEvent("reset-failed");
      throw err;
    }
  });

  bus.register("simulation.set_input.request", async (msg) => {
    if (!session) throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "no loaded session");
    const { channel, value, component } = msg.payload ?? {};
    await session.setInput({ channel, value, component });
    const timeNs = store.read("simulation").timeNs;
    journal.push({ timeNs, channel, value, component: component ?? null });
    if (journal.length > JOURNAL_LIMIT) journal.shift();
    return { channel, value, timeNs };
  });

  bus.register("simulation.snapshot.request", async (msg) => {
    if (!session) throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "no loaded session");
    const { label } = msg.payload ?? {};
    const snap = await session.snapshot(label);
    return { snapshotId: snap.id, label: snap.label ?? null, timeNs: store.read("simulation").timeNs };
  });

  bus.register("simulation.restore.request", async (msg) => {
    if (!session) throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "no loaded session");
    const { snapshotId } = msg.payload ?? {};
    const engineState = await session.restore(snapshotId);
    persistEngineState(engineState, { status: engineState.status === "running" ? "paused" : engineState.status });
    stateEvent("restore");
    return { status: store.read("simulation").status, timeNs: engineState.timeNs, cycles: engineState.cycles };
  });

  // A new netlist revision marks the loaded engine stale; never hot-swap.
  bus.subscribe("circuit.netlist.changed", () => {
    const sim = store.read("simulation");
    if (sim.status === "idle") return;
    store.transaction("simulation", "simulation", (draft) => {
      draft.netlistStale = true;
    });
  });

  /** Worker-loop pump: step additional budgets while running. */
  async function pump({ budgets = 1, maxCycles } = {}) {
    const results = [];
    for (let i = 0; i < budgets; i += 1) {
      if (store.read("simulation").status !== "running") break;
      results.push(await advanceBudget({ cycles: maxCycles }));
    }
    if (results.length > 0) stateEvent("budget");
    return results;
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    if (session) {
      await session.dispose();
      session = null;
    }
  }

  return {
    id: "simulation",
    pump,
    dispose,
    journal: () => [...journal],
    timeForCycles(cycles) {
      const clockHz = store.read("simulation").clockHz;
      if (!clockHz) return null;
      return Math.floor((cycles * 1e9) / clockHz);
    },
  };
}

export function artifactHex(bytes) {
  return hexOf(bytes);
}
