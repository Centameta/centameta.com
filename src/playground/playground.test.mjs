// Contract tests for the playground scaffold. Run with:
//   node --test src/playground/playground.test.mjs
// No external dependencies; Node >= 20.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

import { sha256Hex } from "./hash.mjs";
import {
  SCHEMA_VERSION,
  PANE_IDS,
  PlaygroundError,
  COMMAND_ERROR_CODES,
  validateNetlist,
  runERC,
  ercErrors,
  ercWarnings,
  canonicalizeNetlist,
  canonicalizeNetlistObject,
  netlistToLabwiredManifest,
} from "./contracts.mjs";
import { validateEnvelope, createBus, MAX_PAYLOAD_BYTES } from "./events.mjs";
import { createStore } from "./store.mjs";
import {
  LAYOUTS,
  DOM_ORDER,
  TAB_ORDER,
  resolveLayout,
  paneSpans,
  validateLayouts,
  gridTemplateAreas,
} from "./layout.mjs";
import { createMockLabwiredEngine, assertEngineAdapter, ENGINE_SESSION_METHODS } from "./adapters/labwired.mjs";
import {
  validateWireMessage,
  projectWireMessage,
  toWireTelemetry,
  toWireConfig,
  validateEndpoint,
  defaultEndpoint,
  topicFor,
  findSecretFields,
} from "./adapters/nixy-edge.mjs";
import { createPlayground } from "./index.mjs";
import {
  SESSION_SCHEMA_VERSION,
  parseSession,
  parseYaml,
  parseSpiceNetlist,
  derivePanels,
  downsample,
} from "./session.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");

function fixture(name) {
  return JSON.parse(readFileSync(join(here, "fixtures", `${name}.json`), "utf8"));
}

function comp(netlist, id) {
  const found = netlist.components.find((c) => c.id === id);
  if (!found) throw new Error(`fixture component "${id}" missing`);
  return found;
}

function probe(netlist, id) {
  const found = netlist.probes.find((p) => p.id === id);
  if (!found) throw new Error(`fixture probe "${id}" missing`);
  return found;
}

function clone(value) {
  return structuredClone(value);
}

async function settle(playground, type, payload = {}, options = {}) {
  const response = await playground.dispatch(type, payload, options);
  return response.payload;
}

// ---------------------------------------------------------------------------
// 1. SHA-256 helper
// ---------------------------------------------------------------------------

test("hash: sha256 matches FIPS 180-4 vectors and node:crypto", () => {
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(
    sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  );
  for (let i = 0; i < 12; i += 1) {
    const bytes = new Uint8Array(randomBytes(i * 37));
    assert.equal(sha256Hex(bytes), createHash("sha256").update(bytes).digest("hex"));
  }
  // 1 MiB of 'a' exercises multi-block padding.
  const big = new TextEncoder().encode("a".repeat(1_000_000));
  assert.equal(sha256Hex(big), createHash("sha256").update(big).digest("hex"));
});

// ---------------------------------------------------------------------------
// 2. Layout grid (§4)
// ---------------------------------------------------------------------------

test("layout: three templates validate and match the documented spans", () => {
  const result = validateLayouts();
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);

  const desktop = paneSpans("desktop");
  assert.deepEqual(desktop, {
    circuit: { columns: 6, rows: 2 },
    simulation: { columns: 7, rows: 1 },
    "code-editor": { columns: 6, rows: 1 },
    "edge-device": { columns: 3, rows: 1 },
    server: { columns: 3, rows: 1 },
    dashboard: { columns: 5, rows: 1 },
  });

  const medium = paneSpans("medium");
  assert.deepEqual(medium, {
    circuit: { columns: 6, rows: 1 },
    "code-editor": { columns: 3, rows: 1 },
    "edge-device": { columns: 3, rows: 1 },
    server: { columns: 6, rows: 1 },
    simulation: { columns: 3, rows: 1 },
    dashboard: { columns: 3, rows: 1 },
  });

  assert.equal(paneSpans("narrow"), null);
  assert.equal(resolveLayout(1280), "desktop");
  assert.equal(resolveLayout(1920), "desktop");
  assert.equal(resolveLayout(1279), "medium");
  assert.equal(resolveLayout(768), "medium");
  assert.equal(resolveLayout(767), "narrow");
  assert.equal(resolveLayout(390), "narrow");
  assert.deepEqual([...TAB_ORDER], ["circuit", "simulation", "code-editor", "edge-device", "server", "dashboard"]);
  assert.deepEqual([...DOM_ORDER], ["circuit", "code-editor", "edge-device", "server", "simulation", "dashboard"]);
  assert.equal(LAYOUTS.narrow.keepsPanesMounted, true);
  assert.match(gridTemplateAreas("desktop"), /"circuit circuit circuit circuit circuit circuit code/);
  assert.equal(gridTemplateAreas("narrow"), null);
});

// ---------------------------------------------------------------------------
// 3. Netlist validation, ERC, canonicalization, manifest (§7.3, §7.4)
// ---------------------------------------------------------------------------

test("netlist: both golden fixtures validate and pass ERC cleanly", () => {
  for (const name of ["rc-oscilloscope-lab", "capacitive-touch-lab"]) {
    const netlist = fixture(name);
    const validation = validateNetlist(netlist);
    assert.deepEqual(validation.errors, [], `${name} schema errors`);
    assert.equal(validation.ok, true);
    const diagnostics = runERC(netlist);
    assert.deepEqual(diagnostics, [], `${name} ERC diagnostics`);
  }
});

test("netlist: canonical fixtures are byte-identical to the canonical serializer", () => {
  for (const name of ["rc-oscilloscope-lab", "capacitive-touch-lab"]) {
    const raw = readFileSync(join(here, "fixtures", `${name}.json`), "utf8");
    const netlist = JSON.parse(raw);
    const canonical = canonicalizeNetlist(netlist);
    assert.equal(canonical.json, raw, `${name} fixture drift`);
    assert.equal(canonical.json.endsWith("\n"), true);
    assert.equal(canonical.sha256, sha256Hex(raw));
    // Round-trip stability.
    const again = canonicalizeNetlist(JSON.parse(canonical.json));
    assert.equal(again.json, canonical.json);
    assert.equal(again.sha256, canonical.sha256);
  }
});

test("netlist: canonicalization sorts arrays, orders keys, normalizes -0", () => {
  const netlist = fixture("rc-oscilloscope-lab");
  const shuffled = {
    layout: { R1: { x: 200, y: 96, rotation: 0 }, C1: { x: 380, y: 96, rotation: 0 }, GPIO_PA5: { x: 40, y: 96, rotation: 0 }, GPIO_PA0: { x: 560, y: 96, rotation: 0 } },
    probes: [...netlist.probes].reverse(),
    nets: [...netlist.nets].reverse(),
    components: [...netlist.components].reverse().map((c) =>
      c.kind === "resistor" ? { ...c, resistance: { value: c.resistance.value, unit: "ohm" } } : c,
    ),
    mcu: { core_clock_hz: 84000000, chip: "stm32f401", id: "mcu1" },
    title: netlist.title,
    id: netlist.id,
    schema_version: "1.0",
  };
  const a = canonicalizeNetlist(netlist);
  const b = canonicalizeNetlist(shuffled);
  assert.equal(b.json, a.json);
  const obj = canonicalizeNetlistObject(shuffled);
  assert.deepEqual(Object.keys(obj), ["schema_version", "id", "title", "mcu", "components", "nets", "probes", "layout"]);
  assert.deepEqual(obj.components.map((c) => c.id), ["C1", "GPIO_PA0", "GPIO_PA5", "R1"]);
  assert.deepEqual(obj.nets.map((n) => n.id), ["gnd", "in", "out"]);
  assert.deepEqual(Object.keys(obj.layout), ["C1", "GPIO_PA0", "GPIO_PA5", "R1"]);

  // -0 normalizes to 0 (and stays a finite JSON number).
  const negZero = clone(netlist);
  negZero.layout.R1.x = -0;
  const normalized = canonicalizeNetlist(negZero);
  assert.equal(Object.is(normalized.object.layout.R1.x, -0), false);
  assert.match(normalized.json, /"x": 0,/);
  assert.equal(normalized.json.includes("-0"), false);
});

test("netlist: schema validation rejects malformed documents", () => {
  const base = fixture("rc-oscilloscope-lab");
  const cases = [
    ["unknown top-level field", (n) => { n.extra = true; }, "E_UNKNOWN_FIELD"],
    ["wrong schema version", (n) => { n.schema_version = "2.0"; }, "E_SCHEMA_VERSION"],
    ["bad id slug", (n) => { n.id = "Bad ID"; }, "E_INVALID_ID"],
    ["unknown kind", (n) => { comp(n, "R1").kind = "inductor"; }, "E_UNKNOWN_KIND"],
    ["string quantity", (n) => { comp(n, "R1").resistance = "10k"; }, "E_INVALID_VALUE"],
    ["wrong unit", (n) => { comp(n, "R1").resistance.unit = "kohm"; }, "E_INVALID_VALUE"],
    ["non-positive resistance", (n) => { comp(n, "R1").resistance.value = 0; }, "E_INVALID_VALUE"],
    ["missing pins", (n) => { comp(n, "R1").pins = { a: "in" }; }, "E_INVALID_PINS"],
    ["unknown component field", (n) => { comp(n, "R1").power = 1; }, "E_UNKNOWN_FIELD"],
    ["power net without voltage", (n) => { n.nets.push({ id: "vdd", kind: "power" }); }, "E_INVALID_VALUE"],
    ["signal net with voltage", (n) => { n.nets[0].voltage = { value: 3.3, unit: "V" }; }, "E_INVALID_VALUE"],
    ["bad probe unit", (n) => { probe(n, "v_out").unit = "mV"; }, "E_INVALID_VALUE"],
    ["empty components", (n) => { n.components = []; }, "E_INVALID_VALUE"],
  ];
  for (const [label, mutate, code] of cases) {
    const netlist = clone(base);
    mutate(netlist);
    const result = validateNetlist(netlist);
    assert.equal(result.ok, false, label);
    assert.ok(result.errors.some((e) => e.code === code), `${label}: expected ${code}, got ${result.errors.map((e) => e.code)}`);
  }
});

test("ERC: blocking checks produce the documented codes", () => {
  const base = fixture("rc-oscilloscope-lab");
  const codes = (netlist) => runERC(netlist).map((d) => d.code);

  // duplicate id across collections
  let n = clone(base);
  n.components.push({ ...comp(n, "R1"), id: "C1" });
  assert.ok(codes(n).includes("E_DUPLICATE_ID"));

  // unknown net reference
  n = clone(base);
  comp(n, "R1").pins.b = "nowhere";
  assert.ok(codes(n).includes("E_UNKNOWN_NET"));

  // dangling signal net
  n = clone(base);
  n.nets.push({ id: "spare", kind: "signal" });
  n.components.push({
    id: "R9",
    kind: "resistor",
    resistance: { value: 1000, unit: "ohm" },
    pins: { a: "spare", b: "gnd" },
  });
  assert.ok(codes(n).includes("E_DANGLING_NET"));

  // empty net
  n = clone(base);
  n.nets.push({ id: "floating", kind: "signal" });
  assert.ok(codes(n).includes("E_EMPTY_NET"));

  // missing ground
  n = clone(base);
  n.nets = n.nets.filter((net) => net.kind !== "ground");
  n.components = n.components.map((c) => ({ ...c, pins: Object.fromEntries(Object.entries(c.pins).map(([p, v]) => [p, v === "gnd" ? "out" : v])) }));
  assert.ok(codes(n).includes("E_MISSING_GROUND"));

  // invalid value
  n = clone(base);
  comp(n, "R1").resistance = { value: -5, unit: "ohm" };
  assert.ok(codes(n).includes("E_INVALID_VALUE"));

  // unknown mcu
  n = clone(base);
  comp(n, "GPIO_PA5").mcu = "mcu9";
  assert.ok(codes(n).includes("E_UNKNOWN_MCU"));

  // unknown probe target
  n = clone(base);
  probe(n, "v_out").net = "missing";
  assert.ok(codes(n).includes("E_UNKNOWN_PROBE_TARGET"));

  // conflicting ideal voltage sources on the same pair
  n = clone(base);
  n.components.push(
    { id: "V1", kind: "voltage_source", voltage: { value: 3.3, unit: "V" }, pins: { pos: "in", neg: "gnd" } },
    { id: "V2", kind: "voltage_source", voltage: { value: 5.0, unit: "V" }, pins: { pos: "in", neg: "gnd" } },
  );
  assert.ok(codes(n).includes("E_VOLTAGE_SOURCE_CONFLICT"));

  // voltage source disagreeing with a power rail
  n = clone(base);
  n.nets.push({ id: "vdd", kind: "power", voltage: { value: 3.3, unit: "V" } });
  n.components.push({ id: "V1", kind: "voltage_source", voltage: { value: 5, unit: "V" }, pins: { pos: "vdd", neg: "gnd" } });
  n.components.push({ id: "R9", kind: "resistor", resistance: { value: 1000, unit: "ohm" }, pins: { a: "vdd", b: "out" } });
  assert.ok(codes(n).includes("E_VOLTAGE_SOURCE_CONFLICT"));

  // zero-resistance power-to-ground short
  n = clone(base);
  n.nets.push({ id: "vdd", kind: "power", voltage: { value: 3.3, unit: "V" } });
  n.components.push({ id: "SW1", kind: "switch", closed: true, on_resistance: { value: 0, unit: "ohm" }, pins: { a: "vdd", b: "gnd" } });
  n.components.push({ id: "R9", kind: "resistor", resistance: { value: 1000, unit: "ohm" }, pins: { a: "vdd", b: "out" } });
  assert.ok(codes(n).includes("E_POWER_GROUND_SHORT"));

  // duplicate probe + unused component warnings
  n = clone(base);
  n.probes.push({ id: "v_out2", kind: "net_voltage", net: "out", unit: "V" });
  n.nets.push({ id: "vdd", kind: "power", voltage: { value: 3.3, unit: "V" } });
  n.components.push({ id: "R9", kind: "resistor", resistance: { value: 1000, unit: "ohm" }, pins: { a: "vdd", b: "gnd" } });
  const diags = runERC(n);
  assert.ok(diags.some((d) => d.code === "E_DUPLICATE_PROBE" && d.severity === "warning"));
  assert.ok(diags.some((d) => d.code === "W_UNUSED_COMPONENT" && d.severity === "warning"));
  assert.equal(ercErrors(diags).length, 0);
  assert.ok(ercWarnings(diags).length >= 2);
});

test("manifest: netlist projects to LabWired board_io and analog cosim model", () => {
  const netlist = fixture("rc-oscilloscope-lab");
  const manifest = netlistToLabwiredManifest(netlist);
  assert.equal(manifest.chip, "stm32f401");
  assert.equal(manifest.core_clock_hz, 84000000);
  assert.deepEqual(manifest.board_io.map((b) => b.pin), ["PA0", "PA5"]);
  assert.equal(manifest.board_io.find((b) => b.pin === "PA5").signal, "in");
  assert.equal(manifest.cosim_models[0].adapter, "analog");
  assert.match(manifest.cosim_models[0].config.netlist_text, /^R1 in out 10000$/m);
  assert.match(manifest.cosim_models[0].config.netlist_text, /^C1 out 0 1\.000000e-7$/m);
  assert.equal(manifest.cosim_models[0].config.sources.length, 1);
  assert.equal(manifest.cosim_models[0].config.outputs.length, 1);
  assert.equal(manifest.cosim_models[0].config.probes.length, 2);

  const noMcu = {
    schema_version: "1.0",
    id: "no-mcu-lab",
    components: [
      { id: "V1", kind: "voltage_source", voltage: { value: 3.3, unit: "V" }, pins: { pos: "a", neg: "gnd" } },
      { id: "R1", kind: "resistor", resistance: { value: 1000, unit: "ohm" }, pins: { a: "a", b: "gnd" } },
    ],
    nets: [
      { id: "a", kind: "signal" },
      { id: "gnd", kind: "ground" },
    ],
    probes: [{ id: "v_a", kind: "net_voltage", net: "a", unit: "V" }],
  };
  assert.equal(validateNetlist(noMcu).ok, true);
  assert.deepEqual(runERC(noMcu), []);
  assert.throws(() => netlistToLabwiredManifest(noMcu), (err) => err.code === COMMAND_ERROR_CODES.UNSUPPORTED_NETLIST);

  const badErc = clone(netlist);
  comp(badErc, "R1").resistance = { value: -1, unit: "ohm" };
  assert.throws(() => netlistToLabwiredManifest(badErc), (err) => err instanceof PlaygroundError && err.code === COMMAND_ERROR_CODES.NETLIST_SCHEMA);
});

// ---------------------------------------------------------------------------
// 4. Envelope + bus (§6)
// ---------------------------------------------------------------------------

function validEvent(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    kind: "event",
    event_id: "evt_1",
    seq: 1,
    type: "simulation.state.changed",
    source: "simulation",
    target: "*",
    time_ns: null,
    correlation_id: null,
    causation_id: null,
    payload: {},
    ...overrides,
  };
}

test("envelope: validation rejects malformed messages", () => {
  assert.equal(validateEnvelope(validEvent()).ok, true);
  const cases = [
    ["unknown kind", { kind: "note" }],
    ["unknown source", { source: "mystery" }],
    ["unknown target", { target: "mystery" }],
    ["broadcast command", { kind: "command", correlation_id: "cmd_1", target: "*" }],
    ["missing correlation on command", { kind: "command", target: "simulation" }],
    ["bad type", { type: "BadType" }],
    ["bad seq", { seq: -1 }],
    ["bad time_ns", { time_ns: -5 }],
    ["non-object payload", { payload: "text" }],
    ["stream without cursor", { kind: "stream", stream: "simulation.trace", target: "*" }],
    ["oversize payload", { payload: { blob: "x".repeat(MAX_PAYLOAD_BYTES + 10) } }],
  ];
  for (const [label, override] of cases) {
    assert.equal(validateEnvelope(validEvent(override)).ok, false, label);
  }
});

test("bus: publish/request, correlation, duplicate ids, unsupported commands", async () => {
  const bus = createBus();
  const seen = [];
  bus.subscribe("simulation.*", (msg) => seen.push(msg.type));
  bus.register("demo.echo.request", async (msg) => ({ echoed: msg.payload.value }));
  bus.register("demo.fail.request", async () => {
    throw new PlaygroundError(COMMAND_ERROR_CODES.STATE, "not ready", { details: { status: "idle" } });
  });

  const ok = await bus.request("demo.echo.request", { value: 7 }, { source: "shell", target: "simulation" });
  assert.equal(ok.payload.ok, true);
  assert.equal(ok.payload.payload.echoed, 7);
  assert.equal(ok.kind, "response");
  assert.equal(ok.type, "demo.echo.response");
  assert.ok(ok.correlation_id);
  assert.equal(ok.causation_id, ok.causation_id);

  const failed = await bus.request("demo.fail.request", {}, { source: "shell", target: "simulation" });
  assert.equal(failed.payload.ok, false);
  assert.equal(failed.payload.error.code, COMMAND_ERROR_CODES.STATE);
  assert.equal(failed.payload.error.retryable, false);
  assert.deepEqual(failed.payload.error.details, { status: "idle" });

  const unsupported = await bus.request("demo.nope.request", {}, { source: "shell", target: "simulation" });
  assert.equal(unsupported.payload.ok, false);
  assert.equal(unsupported.payload.error.code, COMMAND_ERROR_CODES.UNSUPPORTED_COMMAND);

  const event = bus.publish({ kind: "event", type: "simulation.state.changed", source: "simulation", target: "*", payload: { status: "ready" } });
  assert.ok(seen.includes("simulation.state.changed"));
  assert.equal(seen.includes("demo.echo.response"), false);
  assert.equal(event.seq > 0, true);

  const seqs = [];
  bus.subscribeAll((msg) => seqs.push(msg.seq));
  bus.publish({ kind: "event", type: "edge.log", source: "edge-device", target: "*", payload: {} });
  bus.publish({ kind: "event", type: "edge.log", source: "edge-device", target: "*", payload: {} });
  assert.equal(seqs[1] > seqs[0], true);

  assert.throws(
    () => {
      bus.publish({ kind: "event", type: "edge.log", source: "edge-device", target: "*", payload: {}, event_id: "fixed" });
      bus.publish({ kind: "event", type: "edge.log", source: "edge-device", target: "*", payload: {}, event_id: "fixed" });
    },
    (err) => err.code === COMMAND_ERROR_CODES.VALIDATION,
  );
  await assert.rejects(
    () => bus.request("demo.echo.request", {}, { source: "shell", target: "*" }),
    (err) => err.code === COMMAND_ERROR_CODES.VALIDATION,
  );
});

// ---------------------------------------------------------------------------
// 5. Store ownership (§5)
// ---------------------------------------------------------------------------

test("store: single-owner writes, revisions, subscriptions, frozen reads", () => {
  const store = createStore({
    a: { owner: "circuit", value: { count: 0, nested: { items: [] } } },
    b: { owner: "server", value: { flag: false } },
  });
  const events = [];
  const unsubscribe = store.subscribe("a", (e) => events.push(e.revision));

  assert.throws(
    () => store.transaction("server", "a", (draft) => { draft.count = 1; }),
    (err) => err.code === COMMAND_ERROR_CODES.VALIDATION,
  );
  assert.equal(store.read("a").count, 0);

  const first = store.transaction("circuit", "a", (draft) => { draft.count = 1; draft.nested.items.push("x"); });
  assert.equal(first.changed, true);
  assert.equal(first.revision, 1);
  assert.equal(store.revision("a"), 1);
  assert.deepEqual(events, [1]);
  assert.equal(Object.isFrozen(store.read("a")), true);
  assert.throws(() => { store.read("a").count = 99; });

  const noop = store.transaction("circuit", "a", (draft) => { draft.count = 1; });
  assert.equal(noop.changed, false);
  assert.equal(store.revision("a"), 1);

  const snap = store.snapshot();
  snap.a.value.count = 42;
  assert.equal(store.read("a").count, 1);
  unsubscribe();
  store.transaction("circuit", "a", (draft) => { draft.count = 2; });
  assert.deepEqual(events, [1]);
  assert.equal(store.read("b").flag, false);
});

// ---------------------------------------------------------------------------
// 6. Playground wiring + simulation lifecycle (§8)
// ---------------------------------------------------------------------------

async function bootPlayground({ netlist = "rc-oscilloscope-lab", now } = {}) {
  const playground = await createPlayground({ initialNetlist: fixture(netlist), now });
  return playground;
}

test("simulation: load, run, pump, pause, step, reset, stale netlist", async () => {
  const playground = await bootPlayground();
  const { store, panes } = playground;

  assert.equal(store.read("simulation").status, "idle");
  assert.equal(store.read("circuit").netlistRevision, 1);

  // Build firmware artifact through the editor, then load it into simulation.
  const saved = await settle(playground, "editor.file.save.request", {
    path: "src/main.rs",
    content: "fn main() { loop {} }\n",
    baseRevision: null,
  });
  assert.equal(saved.ok, true);
  const build = await settle(playground, "editor.build.request", {
    target: { mcu: "mcu1", chip: "stm32f401", arch: "arm" },
  });
  assert.equal(build.ok, true);
  assert.equal(build.payload.ok, true);
  const artifact = build.payload.artifact;
  assert.equal(artifact.kind, "elf");
  assert.equal(artifact.target, "stm32f401");
  assert.equal(artifact.sizeBytes, 32);

  const traceFrames = [];
  playground.bus.subscribe("simulation.trace", (msg) => traceFrames.push(msg));
  const stateEvents = [];
  playground.bus.subscribe("simulation.state.changed", (msg) => stateEvents.push(msg.payload));

  const load = await settle(playground, "editor.artifact.load.request", {
    artifact,
    options: { maxCyclesPerBudget: 84_000, analogStepNs: 10_000 },
  });
  assert.equal(load.ok, true);
  let sim = store.read("simulation");
  assert.equal(sim.status, "ready");
  assert.equal(sim.artifactHash, artifact.sha256);
  assert.deepEqual(sim.channels.map((c) => c.id), ["pa5_level", "v_out"]);
  assert.equal(sim.fidelityGaps.length, 1);
  assert.equal(sim.capabilities.analog, true);

  // Run executes one bounded budget.
  const run = await settle(playground, "simulation.run.request", {});
  assert.equal(run.ok, true);
  sim = store.read("simulation");
  assert.equal(sim.status, "running");
  assert.ok(sim.cycles > 0);
  assert.equal(sim.timeNs, Math.floor((sim.cycles * 1e9) / 84_000_000));
  assert.ok(traceFrames.length >= 1);
  assert.equal(traceFrames[0].kind, "stream");
  assert.ok(traceFrames[0].payload.samples.length > 0);
  assert.ok(traceFrames[0].cursor > 0);

  // Pump two more budgets.
  const before = sim.cycles;
  const pumped = await panes.simulation.pump({ budgets: 2 });
  assert.equal(pumped.length, 2);
  sim = store.read("simulation");
  assert.ok(sim.cycles > before);
  assert.ok(traceFrames.length >= 3);

  // Step while running is rejected.
  const stepWhileRunning = await settle(playground, "simulation.step.request", { mode: "instruction" });
  assert.equal(stepWhileRunning.ok, false);
  assert.equal(stepWhileRunning.error.code, COMMAND_ERROR_CODES.STATE);

  // Pause, then step single instruction and N cycles.
  const pause = await settle(playground, "simulation.pause.request", {});
  assert.equal(pause.payload.status, "paused");
  const cyclesAtPause = store.read("simulation").cycles;
  const step1 = await settle(playground, "simulation.step.request", { mode: "instruction" });
  assert.equal(step1.payload.cycles, cyclesAtPause + 1);
  assert.equal(store.read("simulation").status, "paused");
  const stepN = await settle(playground, "simulation.step.request", { mode: "cycles", count: 10 });
  assert.equal(stepN.payload.cycles, cyclesAtPause + 11);
  const sourceLine = await settle(playground, "simulation.step.request", { mode: "source_line" });
  assert.equal(sourceLine.ok, false);
  assert.equal(sourceLine.error.code, COMMAND_ERROR_CODES.UNSUPPORTED);

  // Reset rebuilds the engine and zeroes the clock/cursors.
  const reset = await settle(playground, "simulation.reset.request", {});
  assert.equal(reset.payload.status, "ready");
  sim = store.read("simulation");
  assert.equal(sim.timeNs, 0);
  assert.equal(sim.cycles, 0);
  assert.equal(sim.traceCursor, 0);
  assert.equal(sim.status, "ready");
  assert.ok(stateEvents.some((e) => e.reason === "reset"));

  // A netlist edit marks the loaded simulation stale without resetting it.
  const edited = clone(fixture("rc-oscilloscope-lab"));
  edited.title = "RC lab (edited)";
  const replace = await settle(playground, "circuit.netlist.replace.request", { netlist: edited, baseRevision: 1 });
  assert.equal(replace.ok, true);
  assert.equal(store.read("circuit").netlistRevision, 2);
  assert.equal(store.read("simulation").netlistStale, true);
  assert.equal(store.read("simulation").status, "ready");

  // Bad baseRevision conflicts.
  const conflict = await settle(playground, "circuit.netlist.replace.request", { netlist: edited, baseRevision: 1 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, COMMAND_ERROR_CODES.REVISION_CONFLICT);

  // ERC errors block netlist replacement (schema-valid, electrically invalid).
  const broken = clone(edited);
  broken.nets.push({ id: "spare", kind: "signal" });
  const ercFail = await settle(playground, "circuit.netlist.replace.request", { netlist: broken });
  assert.equal(ercFail.ok, false);
  assert.equal(ercFail.error.code, COMMAND_ERROR_CODES.ERC);

  await playground.dispose();
});

test("simulation: target mismatch, failed load keeps prior session, snapshots, inputs", async () => {
  const playground = await bootPlayground({ netlist: "capacitive-touch-lab" });
  const { store } = playground;

  const saved = await settle(playground, "editor.file.save.request", { path: "src/main.c", content: "int main(void) { return 0; }\n" });
  assert.equal(saved.ok, true);
  const built = await settle(playground, "editor.build.request", {
    target: { mcu: "mcu1", chip: "stm32f401", arch: "arm" },
  });
  assert.equal(built.payload.ok, true);
  const artifact = built.payload.artifact;

  // Artifact built for another chip is rejected before the engine is touched.
  const mismatch = await settle(playground, "editor.artifact.load.request", {
    artifact: { ...artifact, target: "stm32f407" },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, COMMAND_ERROR_CODES.ARTIFACT_TARGET_MISMATCH);
  assert.equal(store.read("simulation").status, "idle");

  const loaded = await settle(playground, "editor.artifact.load.request", { artifact });
  assert.equal(loaded.ok, true);
  assert.equal(store.read("simulation").status, "ready");

  // Failed second load (bad target) preserves the ready session.
  const failedLoad = await settle(playground, "editor.artifact.load.request", {
    artifact: { ...artifact, target: "nrf52840" },
  });
  assert.equal(failedLoad.ok, false);
  assert.equal(failedLoad.error.code, COMMAND_ERROR_CODES.ARTIFACT_TARGET_MISMATCH);
  assert.equal(store.read("simulation").status, "ready");

  // A direct engine-level load failure records lastError and keeps the session.
  const directFail = await settle(playground, "simulation.load.request", {
    artifact: {
      ...artifact,
      target: "nrf52840",
      bytes: playground.panes["code-editor"].artifactBytes(artifact.sha256),
    },
    netlist: fixture("capacitive-touch-lab"),
  });
  assert.equal(directFail.ok, false);
  assert.equal(store.read("simulation").status, "ready");
  assert.equal(store.read("simulation").lastError.code, COMMAND_ERROR_CODES.ARTIFACT_TARGET_MISMATCH);

  // Edge device virtual inputs are derived from netlist switches.
  const edge = store.read("edge");
  assert.deepEqual(Object.keys(edge.inputs), ["SW_FINGER"]);

  const inputResponse = await settle(playground, "edge.set_input.request", { channel: "SW_FINGER", value: 1 });
  assert.equal(inputResponse.ok, true);
  assert.equal(inputResponse.payload.applied, true);
  assert.equal(store.read("edge").inputs.SW_FINGER.value, 1);
  assert.deepEqual(playground.panes.simulation.journal().at(-1), {
    timeNs: 0,
    channel: "SW_FINGER",
    value: 1,
    component: "SW_FINGER",
  });

  const badInput = await settle(playground, "edge.set_input.request", { channel: "SW_FINGER", value: 2 });
  assert.equal(badInput.ok, false);
  assert.equal(badInput.error.code, COMMAND_ERROR_CODES.VALIDATION);
  const unknownInput = await settle(playground, "edge.set_input.request", { channel: "nope", value: 1 });
  assert.equal(unknownInput.ok, false);

  // Snapshot / restore replaces engine state and clock.
  await settle(playground, "simulation.run.request", { maxCycles: 1000 });
  await settle(playground, "simulation.pause.request", {});
  const snap = await settle(playground, "simulation.snapshot.request", { label: "after-run" });
  assert.equal(snap.payload.snapshotId, 1);
  const snapCycles = store.read("simulation").cycles;
  await settle(playground, "simulation.step.request", { mode: "cycles", count: 500 });
  assert.ok(store.read("simulation").cycles > snapCycles);
  const restored = await settle(playground, "simulation.restore.request", { snapshotId: 1 });
  assert.equal(restored.payload.cycles, snapCycles);
  assert.equal(store.read("simulation").timeNs, Math.floor((snapCycles * 1e9) / 84_000_000));

  await playground.dispose();
});

test("engine adapter: mock satisfies the documented session surface", async () => {
  const adapter = createMockLabwiredEngine();
  assert.equal(assertEngineAdapter(adapter), adapter);
  const session = await adapter.createSession({
    firmware: new Uint8Array([1, 2, 3]),
    netlist: fixture("rc-oscilloscope-lab"),
    systemManifest: netlistToLabwiredManifest(fixture("rc-oscilloscope-lab")),
    options: { maxCyclesPerBudget: 1000, analogStepNs: 1000 },
  });
  for (const method of ENGINE_SESSION_METHODS) {
    assert.equal(typeof session[method], "function", `missing ${method}`);
  }
  await session.stepBudget({ cycles: 1000 });
  const batch = await session.readTrace(0, 100);
  assert.ok(batch.samples.length > 0);
  assert.equal(batch.samples[0].time_ns, 1000);
  await assert.rejects(
    () => adapter.createSession({ firmware: new Uint8Array(), netlist: fixture("rc-oscilloscope-lab"), systemManifest: {} }),
    (err) => err.code === COMMAND_ERROR_CODES.ENGINE,
  );
});

// ---------------------------------------------------------------------------
// 7. Code editor (§9)
// ---------------------------------------------------------------------------

test("editor: file tree, CAS saves, path safety, diagnostics, deterministic builds", async () => {
  const playground = await bootPlayground();
  const { store } = playground;

  const created = await settle(playground, "editor.file.save.request", {
    path: "src/main.rs",
    content: "fn main() {\n    let x = 1;\n}\n",
    baseRevision: null,
  });
  assert.equal(created.ok, true);
  assert.equal(created.payload.revision, 1);
  assert.equal(created.payload.language, "rust");
  assert.equal(store.read("editor").files.length, 1);

  const opened = await settle(playground, "editor.file.open.request", { path: "src/main.rs" });
  assert.equal(opened.payload.content, "fn main() {\n    let x = 1;\n}\n");
  assert.equal(store.read("editor").openFile, "src/main.rs");

  // Compare-and-swap conflict preserves the buffer.
  const conflict = await settle(playground, "editor.file.save.request", {
    path: "src/main.rs",
    content: "fn main() {}\n",
    baseRevision: 0,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, COMMAND_ERROR_CODES.FILE_REVISION_CONFLICT);
  assert.equal(store.read("editor").buffers["src/main.rs"], "fn main() {\n    let x = 1;\n}\n");

  const updated = await settle(playground, "editor.file.save.request", {
    path: "src/main.rs",
    content: "fn main() {}\n",
    baseRevision: 1,
  });
  assert.equal(updated.payload.revision, 2);

  // Path traversal and absolute paths are rejected.
  for (const bad of ["../escape.c", "/etc/passwd", "a/../../b.c", "a\\b.c", ""]) {
    const res = await settle(playground, "editor.file.save.request", { path: bad, content: "x" });
    assert.equal(res.ok, false, `expected rejection for "${bad}"`);
  }

  // Syntax diagnostics update and mark the buffer dirty.
  const diagEvents = [];
  playground.bus.subscribe("editor.diagnostics.updated", (msg) => diagEvents.push(msg.payload));
  const edit = playground.panes["code-editor"].updateBuffer("src/main.rs", "fn main() {\n    let x = 1;\n");
  assert.equal(edit.dirty, true);
  assert.equal(edit.diagnostics.length, 1);
  assert.equal(edit.diagnostics[0].code, "E_SYNTAX");
  assert.equal(edit.diagnostics[0].line, 1);
  assert.ok(diagEvents.length >= 1);
  assert.equal(store.read("editor").files[0].dirty, true);

  // Broken source fails the build without producing an artifact.
  const brokenBuild = await settle(playground, "editor.build.request", {
    target: { mcu: "mcu1", chip: "stm32f401", arch: "arm" },
  });
  assert.equal(brokenBuild.payload.ok, false);
  assert.equal(store.read("editor").buildStatus, "failed");

  // Fix, rebuild twice: identical cacheKey/artifact hash (deterministic).
  playground.panes["code-editor"].updateBuffer("src/main.rs", "fn main() {}\n");
  const b1 = await settle(playground, "editor.build.request", { target: { mcu: "mcu1", chip: "stm32f401", arch: "arm" } });
  const b2 = await settle(playground, "editor.build.request", { target: { mcu: "mcu1", chip: "stm32f401", arch: "arm" } });
  assert.equal(b1.payload.ok, true);
  assert.equal(b1.payload.cacheKey, b2.payload.cacheKey);
  assert.equal(b1.payload.artifact.sha256, b2.payload.artifact.sha256);
  assert.equal(store.read("editor").lastArtifact.sha256, b1.payload.artifact.sha256);

  // Rename and delete keep the tree consistent.
  const renamed = playground.panes["code-editor"].renameFile("src/main.rs", "src/app.rs");
  assert.equal(renamed.to, "src/app.rs");
  assert.equal(store.read("editor").buffers["src/main.rs"], undefined);
  assert.ok(store.read("editor").buffers["src/app.rs"].includes("fn main"));
  playground.panes["code-editor"].deleteFile("src/app.rs");
  assert.equal(store.read("editor").files.length, 0);

  await playground.dispose();
});

// ---------------------------------------------------------------------------
// 8. Edge Device, Server, Dashboard (§10–§12)
// ---------------------------------------------------------------------------

test("server: endpoint validation, secret rejection, connection controls", async () => {
  const playground = await bootPlayground();
  const { store } = playground;

  const defaults = store.read("server").endpoints;
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].mode, "simulated");
  assert.equal(store.read("server").connections["local-mqtt"], "disconnected");

  const secretEndpoint = { ...defaultEndpoint({ id: "bad-mqtt" }), password: "hunter2" };
  const rejected = await settle(playground, "server.endpoint.configure.request", { endpoint: secretEndpoint });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, COMMAND_ERROR_CODES.SECRET_FIELD_REJECTED);
  assert.equal(findSecretFields(secretEndpoint).includes("password"), true);

  const nestedSecret = { ...defaultEndpoint({ id: "nested" }), headers: { Authorization: "Bearer x" } };
  const nestedRejected = await settle(playground, "server.endpoint.configure.request", { endpoint: nestedSecret });
  assert.equal(nestedRejected.ok, false);
  assert.equal(nestedRejected.error.code, COMMAND_ERROR_CODES.SECRET_FIELD_REJECTED);

  const invalid = await settle(playground, "server.endpoint.configure.request", {
    endpoint: { ...defaultEndpoint({ id: "Bad Id", port: 70000 }) },
  });
  assert.equal(invalid.ok, false);

  const configured = await settle(playground, "server.endpoint.configure.request", {
    endpoint: defaultEndpoint({ id: "external-broker", mode: "external", host: "broker.example.com", tls: true }),
  });
  assert.equal(configured.ok, true);
  assert.equal(configured.payload.connection, "disconnected");

  const unconfirmed = await settle(playground, "server.connection.request", { endpointId: "external-broker", action: "connect" });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.error.code, COMMAND_ERROR_CODES.EXTERNAL_OPT_IN_REQUIRED);

  const confirmed = await settle(playground, "server.connection.request", {
    endpointId: "external-broker",
    action: "connect",
    confirmExternal: "external-broker",
  });
  assert.equal(confirmed.payload.status, "connected");

  const simConnect = await settle(playground, "server.connection.request", { endpointId: "local-mqtt", action: "connect" });
  assert.equal(simConnect.payload.status, "connected");
  const disconnected = await settle(playground, "server.connection.request", { endpointId: "local-mqtt", action: "disconnect" });
  assert.equal(disconnected.payload.status, "disconnected");

  assert.equal(validateEndpoint(defaultEndpoint()).ok, true);
  assert.equal(validateEndpoint(defaultEndpoint({ port: 0 })).ok, false);
  assert.equal(validateEndpoint(defaultEndpoint({ topicPrefix: "bad prefix+" })).ok, false);
  assert.equal(validateEndpoint({ ...defaultEndpoint(), token: "x" }).errors[0].code, COMMAND_ERROR_CODES.SECRET_FIELD_REJECTED);

  await playground.dispose();
});

test("wire protocol: JSON projection, version rules, topics", () => {
  const wire = toWireTelemetry({
    nodeId: "01010101010101010101010101010101",
    recordId: "0000000000000001000000000000002a",
    temperatureCentiC: 2470,
  });
  assert.deepEqual(projectWireMessage(wire), {
    kind: "Telemetry",
    nodeId: "01010101010101010101010101010101",
    recordId: "0000000000000001000000000000002a",
    temperatureCentiC: 2470,
  });
  assert.equal(validateWireMessage({ ...wire, payload: { ...wire.payload, node: "XYZ" } }).ok, false);
  assert.equal(validateWireMessage({ wire_version: 1, message: "Ack", payload: { node: wire.payload.node, records: [] } }).ok, false);
  assert.equal(validateWireMessage({ wire_version: 2, message: "Ack", payload: { node: wire.payload.node, records: [] } }).ok, true);
  assert.equal(validateWireMessage({ wire_version: 2, message: "Ack", payload: { node: wire.payload.node, records: new Array(17).fill(wire.payload.node) } }).ok, false);

  const cfg = toWireConfig("DesiredConfig", { nodeId: wire.payload.node, revision: 2, intervalMs: 500 });
  assert.equal(projectWireMessage(cfg).revision, 2);
  assert.throws(() => toWireConfig("DesiredConfig", { nodeId: wire.payload.node, revision: 0, intervalMs: 500 }), (err) => err.code === COMMAND_ERROR_CODES.VALIDATION);

  assert.equal(topicFor("centameta/v1", "telemetry", wire.payload.node), `centameta/v1/nodes/${wire.payload.node}/telemetry`);
  assert.equal(topicFor("centameta/v1", "config.desired", wire.payload.node), `centameta/v1/nodes/${wire.payload.node}/config/desired`);
  assert.equal(topicFor("centameta/v1", "config.applied", wire.payload.node), `centameta/v1/nodes/${wire.payload.node}/config/applied`);
  assert.equal(topicFor("centameta/v1", "ack", wire.payload.node), `centameta/v1/nodes/${wire.payload.node}/ack`);
  assert.throws(() => topicFor("centameta/v1", "telemetry", "short"));
});

test("edge → server → dashboard: telemetry, dedupe, freshness, config, commands", async () => {
  let clock = 1_000_000;
  const playground = await bootPlayground({ netlist: "capacitive-touch-lab", now: () => clock });
  const { store, panes } = playground;

  // Connect the simulated broker.
  await settle(playground, "server.connection.request", { endpointId: "local-mqtt", action: "connect" });

  // Register dashboard widgets (valid + invalid).
  const gauge = {
    id: "temperature-gauge",
    kind: "gauge",
    title: "Temperature",
    binding: { source: "edge", stream: "telemetry.temperature_centi_c", transform: "centi_to_c", unit: "°C" },
    range: { min: 0, max: 50 },
    thresholds: [
      { value: 35, severity: "warn" },
      { value: 45, severity: "error" },
    ],
    layout: { x: 0, y: 0, w: 3, h: 2 },
  };
  const widgetOk = await settle(playground, "dashboard.widget.update.request", { widget: gauge });
  assert.equal(widgetOk.ok, true);
  const badStream = await settle(playground, "dashboard.widget.update.request", {
    widget: { ...gauge, id: "bad-widget", binding: { source: "edge", stream: "telemetry.nope" } },
  });
  assert.equal(badStream.ok, false);
  assert.equal(badStream.error.code, COMMAND_ERROR_CODES.UNKNOWN_STREAM);
  const badTransform = await settle(playground, "dashboard.widget.update.request", {
    widget: { ...gauge, id: "bad-transform", binding: { ...gauge.binding, transform: "eval()" } },
  });
  assert.equal(badTransform.ok, false);

  // Freshness starts waiting.
  assert.equal(panes.server.freshness(), "waiting");
  assert.equal(panes.dashboard.refreshFreshness().status, "waiting");

  // Telemetry publish from the edge device.
  const t1 = panes["edge-device"].publishTelemetry(2470, { timeNs: 5_000_000 });
  assert.equal(t1.nodeId, "01010101010101010101010101010101");
  assert.match(t1.recordId, /^[0-9a-f]{32}$/);
  let server = store.read("server");
  assert.equal(server.readings.length, 1);
  assert.equal(server.readings[0].temperatureCentiC, 2470);
  assert.equal(server.telemetryStatus, "live");
  assert.equal(server.messageLog.length >= 2, true);
  const entry = server.messageLog.find((m) => m.topic.endsWith("/telemetry"));
  assert.equal(entry.topic, "centameta/v1/nodes/01010101010101010101010101010101/telemetry");
  assert.equal(entry.qos, 1);
  assert.equal(entry.decoded.temperatureCentiC, 2470);
  assert.equal(entry.duplicate, false);

  // Duplicate (nodeId, recordId) is deduped, not appended.
  playground.bus.publish({
    kind: "event",
    type: "edge.telemetry.publish",
    source: "edge-device",
    target: "*",
    time_ns: 5_000_000,
    payload: t1,
  });
  server = store.read("server");
  assert.equal(server.readings.length, 1);
  assert.equal(server.dedupeCount, 1);
  assert.equal(server.messageLog.at(-1).duplicate, true);

  // Dashboard widget data reflects transformed samples.
  const data = panes.dashboard.widgetData("temperature-gauge");
  assert.equal(data.latest.value, 24.7);
  assert.equal(data.latest.unit, "centiC");
  assert.equal(data.freshness.status, "live");
  assert.equal(data.samples.length, 1);

  // GET /readings mirrors fleet-server headers.
  const readings = await settle(playground, "server.http.request", { method: "GET", path: "/readings" });
  assert.equal(readings.payload.status, 200);
  assert.equal(readings.payload.headers["cache-control"], "no-store");
  assert.equal(readings.payload.headers["x-telemetry-status"], "live");
  assert.deepEqual(readings.payload.body, [
    { node: t1.nodeId, record: t1.recordId, temperature_centi_c: 2470 },
  ]);
  const notFound = await settle(playground, "server.http.request", { method: "GET", path: "/nope" });
  assert.equal(notFound.payload.status, 404);

  // 5 s without readings flips freshness to stale.
  clock += 5001;
  assert.equal(panes.server.freshness(), "stale");
  assert.equal(panes.dashboard.refreshFreshness().status, "stale");
  assert.equal(panes.dashboard.widgetData("temperature-gauge").latest.quality, "stale");
  assert.equal((await settle(playground, "server.http.request", { method: "GET", path: "/readings" })).payload.headers["x-telemetry-status"], "stale");

  // POST /config → desired → edge applies → applied; GET /config returns applied only.
  const postConfig = await settle(playground, "server.http.request", {
    method: "POST",
    path: "/config",
    body: { node: t1.nodeId, revision: 1, interval_ms: 500 },
  });
  assert.equal(postConfig.payload.status, 200);
  assert.equal(postConfig.payload.body.desired.revision, 1);
  assert.equal(postConfig.payload.body.applied.revision, 1);
  assert.equal(store.read("edge").appliedConfig.revision, 1);
  assert.equal(store.read("edge").reportingIntervalMs, 500);
  const getConfig = await settle(playground, "server.http.request", { method: "GET", path: "/config" });
  assert.deepEqual(getConfig.payload.body, [{ node: t1.nodeId, revision: 1, interval_ms: 500 }]);

  // Stale desired revision is ignored by the edge device.
  const stale = await settle(playground, "edge.config.desired", { nodeId: t1.nodeId, revision: 1, intervalMs: 250 });
  assert.equal(stale.payload.applied, false);
  assert.equal(stale.payload.reason, "stale_revision");
  assert.equal(store.read("edge").reportingIntervalMs, 500);
  const foreign = await settle(playground, "edge.config.desired", { nodeId: "ff".repeat(16), revision: 9, intervalMs: 250 });
  assert.equal(foreign.payload.reason, "node_mismatch");

  // Dashboard command: set reporting interval through the server desired/applied path.
  const cmd = await settle(playground, "dashboard.command.request", {
    command: "edge.set_reporting_interval",
    target: "server",
    args: { intervalMs: 250 },
    idempotencyKey: "idem-interval-1",
  });
  assert.equal(cmd.ok, true);
  assert.equal(cmd.payload.status, "confirmed");
  assert.equal(cmd.payload.revision, 2);
  assert.equal(store.read("edge").appliedConfig.intervalMs, 250);
  assert.equal(store.read("edge").appliedConfig.revision, 2);
  assert.equal(store.read("server").desiredConfigs[t1.nodeId].revision, 2);
  assert.equal(store.read("server").appliedConfigs[t1.nodeId].revision, 2);
  assert.equal(store.read("dashboard").pendingCommands["idem-interval-1"].status, "confirmed");
  assert.equal(store.read("dashboard").lastResults["idem-interval-1"].ok, true);

  // Reusing an idempotency key is rate-limited.
  const dup = await settle(playground, "dashboard.command.request", {
    command: "edge.set_reporting_interval",
    target: "server",
    args: { intervalMs: 250 },
    idempotencyKey: "idem-interval-1",
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.error.code, COMMAND_ERROR_CODES.RATE_LIMITED);

  // Dashboard command → edge device set_input (needs a loaded simulation).
  const built = await settle(playground, "editor.build.request", { target: { mcu: "mcu1", chip: "stm32f401", arch: "arm" }, files: [{ path: "src/main.c", content: "int main(void){return 0;}\n" }] });
  assert.equal(built.payload.ok, true);
  const loaded = await settle(playground, "editor.artifact.load.request", { artifact: built.payload.artifact });
  assert.equal(loaded.ok, true);
  const inputCmd = await settle(playground, "dashboard.command.request", {
    command: "edge.set_input",
    target: "edge-device",
    args: { channel: "SW_FINGER", value: 1 },
    idempotencyKey: "idem-input-1",
  });
  assert.equal(inputCmd.payload.status, "confirmed");
  assert.equal(store.read("edge").inputs.SW_FINGER.value, 1);
  assert.equal(playground.panes.simulation.journal().at(-1).channel, "SW_FINGER");

  // Dashboard command → server.reconnect.
  const reconnect = await settle(playground, "dashboard.command.request", {
    command: "server.reconnect",
    target: "server",
    args: { endpointId: "local-mqtt" },
    idempotencyKey: "idem-reconnect-1",
  });
  assert.equal(reconnect.payload.status, "confirmed");
  assert.equal(store.read("server").connections["local-mqtt"], "connected");

  // Unknown commands are rejected at both layers.
  const unknownDash = await settle(playground, "dashboard.command.request", {
    command: "edge.eval",
    target: "edge-device",
    args: {},
    idempotencyKey: "idem-evil",
  });
  assert.equal(unknownDash.ok, false);
  const unknownEdge = await settle(playground, "edge.command.request", { command: "exec_shell", args: {} });
  assert.equal(unknownEdge.ok, false);
  assert.equal(unknownEdge.error.code, COMMAND_ERROR_CODES.UNKNOWN_DEVICE_COMMAND);

  // Serial hook: TEMP=<centiC> lines become telemetry publications.
  const readingsBefore = store.read("server").readings.length;
  playground.bus.publish({
    kind: "event",
    type: "simulation.serial.output",
    source: "simulation",
    target: "*",
    time_ns: 6_000_000,
    payload: { bytes: [], text: "boot ok\nTEMP=2512\n", cursor: 1 },
  });
  server = store.read("server");
  assert.equal(server.readings.length, readingsBefore + 1);
  assert.equal(server.readings.at(-1).temperatureCentiC, 2512);
  assert.ok(store.read("edge").logs.some((l) => l.source === "serial" && l.message === "TEMP=2512"));

  // OTA state is inspect-only: verified stays false.
  const otaEvents = [];
  playground.bus.subscribe("edge.ota.state.changed", (msg) => otaEvents.push(msg.payload));
  const ota = panes["edge-device"].setOtaState("available", { version: "1.2.3", artifactHash: "ab".repeat(32) });
  assert.equal(ota.verified, false);
  assert.equal(ota.state, "available");
  assert.equal(otaEvents.length, 1);

  // Network reset clears telemetry history without touching simulation.
  panes.server.resetNetwork();
  assert.equal(store.read("server").readings.length, 0);
  assert.equal(panes.server.freshness(), "waiting");

  await playground.dispose();
});

// ---------------------------------------------------------------------------
// 9. Static site + scaffold hygiene
// ---------------------------------------------------------------------------

test("static site: existing routes intact, blueprint and scaffold present", () => {
  const indexHtml = readFileSync(join(repoRoot, "index.html"), "utf8");
  assert.match(indexHtml, /https:\/\/app\.labwired\.com\/playground/);
  assert.match(indexHtml, /Playground/);
  for (const page of ["agent/index.html", "dev/index.html", "blogs/index.html", "llms.txt", "sitemap.xml"]) {
    assert.ok(statSync(join(repoRoot, page)).isFile(), `missing ${page}`);
  }

  const doc = readFileSync(join(repoRoot, "docs", "PLAYGROUND_ARCHITECTURE.md"), "utf8");
  for (const heading of [
    "## 4. Layout grid",
    "## 5. State management and synchronization",
    "## 6. Inter-pane message and event contracts",
    "## 7. Circuit Pane",
    "## 8. Simulation Pane",
    "## 9. Code Editor Pane",
    "## 10. Edge Device Pane",
    "## 11. Server Pane",
    "## 12. Dashboard Pane",
    "## 20. Acceptance-criteria traceability",
  ]) {
    assert.ok(doc.includes(heading), `blueprint missing "${heading}"`);
  }
  for (const pane of PANE_IDS) {
    assert.ok(doc.toLowerCase().includes(pane.replace("-", " ")) || doc.toLowerCase().includes(pane), `blueprint missing ${pane}`);
  }

  // Scaffold modules must stay dependency-free and browser-importable.
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith(".mjs") && !full.endsWith(".test.mjs")) files.push(full);
    }
  };
  walk(join(here));
  assert.ok(files.length >= 12, `expected scaffold modules, found ${files.length}`);
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.equal(/from\s+["']node:/.test(source), false, `${file} imports a node builtin`);
    assert.equal(/\brequire\(/.test(source), false, `${file} uses require()`);
  }
  assert.ok(statSync(join(here, "README.md")).isFile());
  assert.ok(statSync(join(here, "fixtures", "rc-oscilloscope-lab.json")).isFile());
  assert.ok(statSync(join(here, "fixtures", "capacitive-touch-lab.json")).isFile());
});

// ---------------------------------------------------------------------------
// 20. Session replay: one session.jsonl text state -> three read-only panels
// ---------------------------------------------------------------------------

function sessionText(records) {
  return `${records.map((record) => JSON.stringify({ schema_version: "1.0", ...record })).join("\n")}\n`;
}

function sessionFixture() {
  return readFileSync(join(here, "fixtures", "rc-oscilloscope-lab.session.jsonl"), "utf8");
}

test("session: reference fixture derives terminal, circuit, and simulation panels", () => {
  const { records, errors } = parseSession(sessionFixture());
  assert.deepEqual(errors, []);
  assert.equal(records.length, 9);
  const panels = derivePanels(records, { sessionErrors: errors });
  assert.equal(panels.schemaVersion, SESSION_SCHEMA_VERSION);
  assert.deepEqual(panels.errors, []);

  // Terminal: every terminal record in seq order.
  assert.deepEqual(panels.terminal.map((line) => line.seq), [1, 2, 3, 4]);
  assert.equal(panels.terminal[0].text, "$ cd examples/playground/rc-oscilloscope-lab");
  assert.match(panels.terminal[3].text, /^\$ labwired test --script test\.yaml/);

  // Circuit: chip identity, board_io, and components/nets from netlist_text.
  assert.deepEqual(panels.circuit.files.map((file) => file.role).sort(), ["chip", "system"]);
  assert.deepEqual(panels.circuit.errors, []);
  assert.equal(panels.circuit.mcu.name, "stm32f401re");
  assert.equal(panels.circuit.mcu.arch, "arm");
  assert.equal(panels.circuit.mcu.core, "cortex-m4");
  assert.deepEqual(
    panels.circuit.boardIo.map((io) => [io.id, io.kind, io.peripheral, io.pin, io.signal]),
    [
      ["rc_step_pa5", "led", "gpioa", 5, "output"],
      ["rc_out_pa0", "adc_input", "adc1", 0, "input"],
    ],
  );
  assert.equal(panels.circuit.externalDevices.length, 0);
  assert.equal(panels.circuit.cosim.length, 1);
  assert.equal(panels.circuit.cosim[0].id, "rc");
  assert.equal(panels.circuit.cosim[0].adapter, "analog");
  assert.equal(panels.circuit.cosim[0].stepNs, 100000);
  assert.deepEqual(
    panels.circuit.components.map((comp) => [comp.name, comp.kind, comp.nodes.join(" "), comp.value]),
    [
      ["Vgpio", "voltage_source", "in 0", "dc 0"],
      ["R1", "resistor", "in out", "10k"],
      ["C1", "capacitor", "out 0", "100n"],
    ],
  );
  assert.deepEqual(panels.circuit.nets.map((net) => net.name), ["in", "0", "out"]);
  const outNet = panels.circuit.nets.find((net) => net.name === "out");
  assert.deepEqual(outNet.connections, [
    { component: "R1", pin: 2 },
    { component: "C1", pin: 1 },
  ]);

  // Simulation: opened by the run record, trace channels over time_ns, gaps.
  const sim = panels.simulation;
  assert.ok(sim, "simulation panel must exist once a run record is present");
  assert.equal(sim.openedBySeq, 7);
  assert.equal(sim.run.runId, "rc-1");
  assert.equal(sim.run.status, "ok");
  assert.equal(sim.run.stopReason, "max_steps");
  assert.equal(sim.run.system, "board/system.yaml");
  assert.equal(sim.trace.format, "csv");
  assert.deepEqual(sim.trace.columns, ["time_ns", "rc.v_out"]);
  assert.equal(sim.trace.sampleCount, 401);
  assert.equal(sim.trace.skippedRows, 0);
  assert.equal(sim.trace.tMinNs, 0);
  assert.equal(sim.trace.tMaxNs, 40000000);
  assert.equal(sim.trace.channels.length, 1);
  const channel = sim.trace.channels[0];
  assert.equal(channel.name, "rc.v_out");
  assert.equal(channel.points.length, 401);
  assert.equal(channel.min, 0);
  assert.equal(channel.max, 3.277362);
  assert.equal(channel.last, 3.277362);
  assert.deepEqual(sim.fidelity.gaps, []);
  assert.deepEqual(sim.errors, []);
});

test("session: simulation panel stays hidden until the first run record", () => {
  const withoutRun = parseSession(
    sessionText([
      { seq: 1, kind: "terminal", text: "$ ls" },
      { seq: 2, kind: "file", path: "board/chip.yaml", content: "name: demo\narch: arm\ncore: cortex-m0\n" },
    ]),
  );
  assert.deepEqual(withoutRun.errors, []);
  const panels = derivePanels(withoutRun.records);
  assert.equal(panels.simulation, null);
  assert.equal(panels.circuit.mcu.name, "demo");
  assert.equal(panels.circuit.files.length, 1);

  // A run record with no matching trace or fidelity still opens the panel.
  const withRun = parseSession(
    sessionText([
      {
        seq: 1,
        kind: "run",
        run_id: "r-9",
        system: "board/system.yaml",
        firmware: "fw.elf",
        status: "error",
        stop_reason: "timeout",
      },
      { seq: 2, kind: "trace", run_id: "other-run", format: "csv", columns: ["time_ns", "x"], data: "0,1\n" },
    ]),
  );
  const sim = derivePanels(withRun.records).simulation;
  assert.ok(sim);
  assert.equal(sim.run.runId, "r-9");
  assert.equal(sim.run.status, "error");
  assert.equal(sim.run.stopReason, "timeout");
  assert.equal(sim.trace, null);
  assert.equal(sim.fidelity, null);
});

test("session: latest file record per path wins and another session changes all three panels", () => {
  const firstSystem = [
    "name: first",
    "chip: board/chip.yaml",
    "external_devices:",
    "  - id: fan-1",
    "    kind: pwm_fan",
    "board_io:",
    "  - id: led_a",
    "    kind: led",
    "    peripheral: gpioa",
    "    pin: 1",
    "    signal: output",
    "cosim_models:",
    "  - id: rc",
    "    adapter: analog",
    "    step_ns: 1000",
    "    config:",
    "      netlist_text: |",
    "        R1 in out 1k",
    "        C1 out 0 1u",
  ].join("\n");
  const secondSystem = firstSystem
    .replace("        R1 in out 1k", "        R1 in out 2k\n        R2 out 0 4k7")
    .replace("    pin: 1", "    pin: 7");

  const sessionA = parseSession(
    sessionText([
      { seq: 1, kind: "terminal", text: "$ run a" },
      { seq: 2, kind: "file", path: "board/chip.yaml", content: "name: chip-a\narch: arm\ncore: cortex-m4\n" },
      { seq: 3, kind: "file", path: "board/system.yaml", content: firstSystem },
      { seq: 4, kind: "file", path: "board/system.yaml", content: secondSystem },
      { seq: 5, kind: "run", run_id: "a-1", system: "board/system.yaml", firmware: "a.elf", status: "ok", stop_reason: "max_steps" },
      { seq: 6, kind: "trace", run_id: "a-1", format: "csv", columns: ["time_ns", "rc.v_out"], data: "0,0\n1000,1.5\n" },
      { seq: 7, kind: "fidelity", run_id: "a-1", gaps: [{ kind: "unmapped_mmio", detail: "read 0x40000000", pc: 134233720, address: 1073741824 }] },
    ]),
  );
  const sessionB = parseSession(
    sessionText([
      { seq: 1, kind: "terminal", text: "$ run b" },
      { seq: 2, kind: "file", path: "board/chip.yaml", content: "name: chip-b\narch: riscv\ncore: rv32imac\n" },
      {
        seq: 3,
        kind: "file",
        path: "board/system.yaml",
        content: [
          "name: second",
          "chip: board/chip.yaml",
          "board_io:",
          "  - id: sensor_b",
          "    kind: i2c_sensor",
          "    peripheral: i2c1",
          "    pin: 3",
          "    signal: input",
          "cosim_models:",
          "  - id: filter",
          "    adapter: analog",
          "    step_ns: 50000",
          "    config:",
          "      netlist_text: |",
          "        L1 in mid 10m",
          "        C2 mid 0 47n",
        ].join("\n"),
      },
      { seq: 4, kind: "run", run_id: "b-2", system: "board/system.yaml", firmware: "b.elf", status: "ok", stop_reason: "halt" },
      { seq: 5, kind: "trace", run_id: "b-2", format: "csv", columns: ["time_ns", "filter.v_mid", "filter.v_out"], data: "0,0,0\n50000,1,2\n" },
      { seq: 6, kind: "fidelity", run_id: "b-2", gaps: [] },
    ]),
  );

  const panelsA = derivePanels(sessionA.records);
  const panelsB = derivePanels(sessionB.records);

  // Latest file record per path wins: the second system.yaml (seq 4) replaces the first.
  const systemA = panelsA.circuit.files.find((file) => file.path === "board/system.yaml");
  assert.equal(systemA.seq, 4);
  assert.deepEqual(panelsA.circuit.components.map((comp) => `${comp.name}=${comp.value}`), ["R1=2k", "R2=4k7", "C1=1u"]);
  assert.equal(panelsA.circuit.boardIo[0].pin, 7);
  assert.deepEqual(panelsA.circuit.externalDevices.map((device) => device.value.id), ["fan-1"]);
  assert.equal(panelsA.simulation.fidelity.gaps[0].kind, "unmapped_mmio");

  // Every panel differs between the two valid sessions with no code change.
  assert.notEqual(panelsA.terminal[0].text, panelsB.terminal[0].text);
  assert.equal(panelsB.terminal[0].text, "$ run b");
  assert.notEqual(panelsA.circuit.mcu.name, panelsB.circuit.mcu.name);
  assert.equal(panelsB.circuit.mcu.name, "chip-b");
  assert.equal(panelsB.circuit.mcu.core, "rv32imac");
  assert.deepEqual(panelsB.circuit.components.map((comp) => comp.name), ["L1", "C2"]);
  assert.deepEqual(panelsB.circuit.boardIo.map((io) => io.id), ["sensor_b"]);
  assert.equal(panelsB.circuit.cosim[0].id, "filter");
  assert.notEqual(panelsA.simulation.run.runId, panelsB.simulation.run.runId);
  assert.equal(panelsB.simulation.run.runId, "b-2");
  assert.equal(panelsB.simulation.run.stopReason, "halt");
  assert.deepEqual(panelsB.simulation.trace.columns, ["time_ns", "filter.v_mid", "filter.v_out"]);
  assert.equal(panelsB.simulation.trace.channels.length, 2);
  assert.deepEqual(panelsB.simulation.fidelity.gaps, []);
});

test("session: board YAML, SPICE, and JSON parse errors are returned as text, not thrown", () => {
  const text = sessionText([
    { seq: 1, kind: "file", path: "board/chip.yaml", content: 'name: "unterminated\narch: arm\n' },
    {
      seq: 2,
      kind: "file",
      path: "board/system.yaml",
      content: [
        "name: broken",
        "chip: board/chip.yaml",
        "board_io:",
        "  - id: led_a",
        "    kind: led",
        "    peripheral: gpioa",
        "    pin: 2",
        "    signal: output",
        "cosim_models:",
        "  - id: rc",
        "    adapter: analog",
        "    config:",
        "      netlist_text: |",
        "        R1 in out",
        "        C1 out 0 100n",
      ].join("\n"),
    },
  ]);
  const { records, errors } = parseSession(text);
  assert.deepEqual(errors, []);
  const panels = derivePanels(records);

  const chip = panels.circuit.files.find((file) => file.path === "board/chip.yaml");
  assert.match(chip.error, /YAML parse error at line 1: unterminated double-quoted string/);
  assert.match(chip.raw, /unterminated/);
  assert.equal(panels.circuit.mcu, null);
  assert.ok(panels.circuit.errors.some((err) => err.source === "yaml" && err.path === "board/chip.yaml"));

  // The malformed SPICE element is reported as text; the valid element still parses.
  assert.ok(
    panels.circuit.errors.some(
      (err) => err.source === "spice" && /cosim model "rc"/.test(err.message) && /missing a value or model/.test(err.message),
    ),
  );
  assert.deepEqual(panels.circuit.components.map((comp) => comp.name), ["C1"]);
  assert.equal(panels.circuit.boardIo[0].id, "led_a");

  // Malformed JSON lines are reported with line numbers; valid records survive.
  const mixed = parseSession(
    [
      '{"schema_version":"1.0","seq":1,"kind":"terminal","text":"ok"}',
      "not json",
      '{"schema_version":"9.9","seq":2,"kind":"terminal","text":"old"}',
      '{"schema_version":"1.0","seq":3,"kind":"bogus"}',
    ].join("\n"),
  );
  assert.equal(mixed.records.length, 1);
  assert.equal(mixed.errors.length, 3);
  assert.equal(mixed.errors[0].line, 2);
  assert.match(mixed.errors[0].message, /invalid JSON/);
  assert.match(mixed.errors[1].message, /unsupported schema_version/);
  assert.match(mixed.errors[2].message, /unknown record kind/);

  // Unsupported YAML constructs raise structured errors with the line number.
  assert.throws(
    () => parseYaml("name: x\n\tarch: y"),
    (err) => err.code === "E_VALIDATION" && /tab indentation/.test(err.message),
  );
  assert.throws(
    () => parseYaml("name: x\nnot a mapping"),
    (err) => err.code === "E_VALIDATION" && /expected "key: value"/.test(err.message),
  );
  assert.throws(
    () => parseYaml("a: {b: 1"),
    (err) => err.code === "E_VALIDATION" && /flow mapping/.test(err.message),
  );
  assert.throws(
    () => parseYaml("list:\n  - a\n   - b"),
    (err) => err.code === "E_VALIDATION" && /unexpected indentation in sequence/.test(err.message),
  );

  // SPICE parser: comments skipped, directives listed, bad elements reported.
  const spice = parseSpiceNetlist("* comment\n.model D D\nR1 in out\nV1 in 0 dc 5\nZ1 a b c\n");
  assert.equal(spice.components.length, 2);
  assert.equal(spice.directives[0].text, ".model D D");
  assert.equal(spice.errors.length, 2);
  assert.match(spice.errors[0].message, /missing a value or model/);
  assert.match(spice.errors[1].message, /unsupported element type "Z"/);
});

test("session: malformed trace rows are reported and valid rows kept", () => {
  const text = sessionText([
    { seq: 1, kind: "run", run_id: "r1", system: "s.yaml", firmware: "f.elf", status: "ok", stop_reason: "max_steps" },
    { seq: 2, kind: "trace", run_id: "r1", format: "csv", columns: ["time_ns", "a", "b"], data: "0,1,2\n10,oops,3\n20,4\n30,5,6\n" },
  ]);
  const panels = derivePanels(parseSession(text).records);
  const trace = panels.simulation.trace;
  assert.equal(trace.sampleCount, 2);
  assert.equal(trace.skippedRows, 2);
  assert.equal(trace.channels.length, 2);
  assert.deepEqual(trace.channels[0].points, [
    [0, 1],
    [30, 5],
  ]);
  assert.deepEqual(trace.channels[1].points, [
    [0, 2],
    [30, 6],
  ]);
  assert.equal(trace.tMinNs, 0);
  assert.equal(trace.tMaxNs, 30);
  assert.equal(panels.simulation.errors.length, 2);
  assert.match(panels.simulation.errors[0].message, /trace row 2: non-numeric a "oops"/);
  assert.match(panels.simulation.errors[1].message, /trace row 3: expected 3 values, found 2/);

  // Unsupported trace format and missing columns are reported, not thrown.
  const odd = derivePanels(
    parseSession(
      sessionText([
        { seq: 1, kind: "run", run_id: "r2", system: "s.yaml", firmware: "f.elf", status: "ok", stop_reason: "max_steps" },
        { seq: 2, kind: "trace", run_id: "r2", format: "vcd", columns: ["time_ns", "a"], data: "" },
        { seq: 3, kind: "fidelity", run_id: "r2", gaps: "none" },
      ]),
    ).records,
  );
  assert.match(odd.simulation.errors[0].message, /unsupported format "vcd"/);
  assert.ok(odd.simulation.errors.some((err) => /gaps must be a list/.test(err.message)));
  assert.deepEqual(odd.simulation.fidelity.gaps, []);
});

test("session: downsample keeps endpoints and bounds the chart polyline", () => {
  const points = Array.from({ length: 401 }, (_, i) => [i * 100000, Math.sin(i / 10)]);
  const thinned = downsample(points, 10);
  assert.equal(thinned.length, 10);
  assert.deepEqual(thinned[0], points[0]);
  assert.deepEqual(thinned[9], points[400]);
  assert.equal(downsample(points, 401), points);
  assert.equal(downsample(points, 1000), points);
});

test("session page: static, read-only, and no network after the initial asset load", () => {
  const html = readFileSync(join(repoRoot, "playground", "index.html"), "utf8");

  // Three panels; the simulation panel starts hidden until a run record renders.
  for (const panel of ["terminal", "circuit", "simulation"]) {
    assert.ok(html.includes(`data-panel="${panel}"`), `page missing ${panel} panel`);
    assert.ok(html.includes(`data-slot="${panel}"`), `page missing ${panel} slot`);
  }
  assert.match(html, /data-panel="simulation"[^>]*hidden/);

  // No buttons, no editable fields, no state-changing pointer/keyboard handlers.
  for (const forbidden of [
    /<button\b/i,
    /<input\b/i,
    /<textarea\b/i,
    /<select\b/i,
    /contenteditable/i,
    /addEventListener/,
    /\bon(click|input|change|keydown|keyup|pointerdown|mousedown)\s*=/i,
  ]) {
    assert.equal(forbidden.test(html), false, `page must not contain ${forbidden}`);
  }

  // One fetch (the session asset); no polling, sockets, or extra requests.
  assert.equal((html.match(/\bfetch\(/g) ?? []).length, 1);
  for (const forbidden of [/XMLHttpRequest/, /WebSocket/, /EventSource/, /sendBeacon/, /setInterval/, /setTimeout/]) {
    assert.equal(forbidden.test(html), false, `page must not use ${forbidden}`);
  }
  assert.ok(html.includes("../src/playground/fixtures/rc-oscilloscope-lab.session.jsonl"));
  assert.ok(html.includes("../src/playground/session.mjs"));
  assert.ok(html.includes("../src/playground/session-render.mjs"));

  // Derivation and render modules stay pure: no network, no listeners, no innerHTML.
  for (const module of ["session.mjs", "session-render.mjs"]) {
    const source = readFileSync(join(here, module), "utf8");
    for (const forbidden of [
      /\bfetch\(/,
      /XMLHttpRequest/,
      /WebSocket/,
      /EventSource/,
      /addEventListener/,
      /innerHTML/,
      /setInterval/,
      /setTimeout/,
    ]) {
      assert.equal(forbidden.test(source), false, `${module} must not contain ${forbidden}`);
    }
  }

  // The vendored fixture is the one the page loads and derives all three panels.
  const panels = derivePanels(parseSession(sessionFixture()).records);
  assert.equal(panels.terminal.length, 4);
  assert.equal(panels.circuit.components.length, 3);
  assert.ok(panels.simulation);
});
