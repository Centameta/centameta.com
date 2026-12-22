// Playground scaffold entry point (§18): wires shell slices, bus, and the six
// pane controllers. No DOM/bundler dependency; importable from browser or Node.

import { SCHEMA_VERSION, PANE_IDS, PlaygroundError, COMMAND_ERROR_CODES } from "./contracts.mjs";
import { createStore } from "./store.mjs";
import { createBus } from "./events.mjs";
import { createMockLabwiredEngine } from "./adapters/labwired.mjs";
import { CIRCUIT_SLICE, createCircuitPane } from "./panes/circuit.mjs";
import { SIMULATION_SLICE, createSimulationPane } from "./panes/simulation.mjs";
import { EDITOR_SLICE, createCodeEditorPane } from "./panes/code-editor.mjs";
import { EDGE_SLICE, createEdgeDevicePane } from "./panes/edge-device.mjs";
import { SERVER_SLICE, createServerPane } from "./panes/server.mjs";
import { DASHBOARD_SLICE, createDashboardPane } from "./panes/dashboard.mjs";

export const DEFAULT_PROJECT = Object.freeze({
  projectId: "untitled",
  name: "Untitled playground",
  schemaVersion: SCHEMA_VERSION,
  dirty: false,
  lastSavedAt: null,
});

export const DEFAULT_UI = Object.freeze({
  activePane: "circuit",
  layout: "desktop",
  paneSizes: {},
  collapsed: [],
  theme: "dark",
  inspectorOpen: false,
});

const TARGET_BY_PREFIX = Object.freeze({
  circuit: "circuit",
  simulation: "simulation",
  editor: "code-editor",
  edge: "edge-device",
  server: "server",
  dashboard: "dashboard",
});

/** Infer the owning pane from a command type's domain prefix. */
export function targetForType(type) {
  const domain = String(type).split(".")[0];
  return TARGET_BY_PREFIX[domain] ?? null;
}

export async function createPlayground({
  adapter = createMockLabwiredEngine(),
  now = () => Date.now(),
  initialNetlist = null,
  initialFiles = [],
} = {}) {
  const store = createStore({
    project: { owner: "shell", value: { ...DEFAULT_PROJECT } },
    ui: { owner: "shell", value: { ...DEFAULT_UI } },
    circuit: { owner: "circuit", value: CIRCUIT_SLICE },
    simulation: { owner: "simulation", value: SIMULATION_SLICE },
    editor: { owner: "code-editor", value: EDITOR_SLICE },
    edge: { owner: "edge-device", value: EDGE_SLICE },
    server: { owner: "server", value: SERVER_SLICE },
    dashboard: { owner: "dashboard", value: DASHBOARD_SLICE },
  });
  const bus = createBus({ now });

  const circuit = createCircuitPane({ store, bus });
  const simulation = createSimulationPane({ store, bus, adapter });
  const codeEditor = createCodeEditorPane({ store, bus, initialFiles });
  const edge = createEdgeDevicePane({ store, bus });
  const server = createServerPane({ store, bus, now });
  const dashboard = createDashboardPane({ store, bus, serverPane: server });

  async function dispatch(type, payload = {}, options = {}) {
    const target = options.target ?? targetForType(type);
    if (!target || !PANE_IDS.includes(target)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `cannot infer target pane for "${type}"`);
    }
    const response = await bus.request(type, payload, {
      source: options.source ?? "shell",
      target,
      timeNs: options.timeNs,
      causationId: options.causationId,
      idempotencyKey: options.idempotencyKey,
    });
    return response;
  }

  /** Dispatch and unwrap: returns the response payload or throws the structured error. */
  async function call(type, payload = {}, options = {}) {
    const response = await dispatch(type, payload, options);
    if (!response.payload.ok) {
      const err = response.payload.error;
      throw new PlaygroundError(err.code, err.message, { retryable: err.retryable, details: err.details });
    }
    return response.payload.payload;
  }

  if (initialNetlist) {
    await call("circuit.netlist.replace.request", { netlist: initialNetlist }, { target: "circuit" });
  }

  return {
    store,
    bus,
    panes: {
      circuit,
      simulation,
      "code-editor": codeEditor,
      "edge-device": edge,
      server,
      dashboard,
    },
    dispatch,
    call,
    snapshot: () => store.snapshot(),
    dispose: async () => {
      await simulation.dispose();
    },
  };
}
