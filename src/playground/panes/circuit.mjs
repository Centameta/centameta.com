// Circuit Pane controller (§7): owns the canonical Circuit Netlist 1.0,
// ERC diagnostics, selection, and LabWired board-text emission (§7.4).

import {
  SCHEMA_VERSION,
  PlaygroundError,
  COMMAND_ERROR_CODES,
  validateNetlist,
  runERC,
  ercErrors,
  ercWarnings,
  canonicalizeNetlist,
} from "../contracts.mjs";
import { toBoardText as emitBoardText } from "../board-text.mjs";

export const CIRCUIT_SLICE = Object.freeze({
  netlist: {
    schema_version: SCHEMA_VERSION,
    id: "untitled",
    components: [],
    nets: [],
    probes: [],
  },
  netlistRevision: 0,
  netlistSha256: null,
  erc: { errors: 0, warnings: 0, diagnostics: [] },
  selection: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

const HISTORY_LIMIT = 50;

export function createCircuitPane({ store, bus }) {
  const history = [];
  const future = [];

  function commit(netlist, reason) {
    const diagnostics = runERC(netlist);
    const canonical = canonicalizeNetlist(netlist);
    let revision = 0;
    store.transaction("circuit", "circuit", (draft) => {
      draft.netlist = canonical.object;
      draft.netlistRevision += 1;
      draft.netlistSha256 = canonical.sha256;
      draft.erc = {
        errors: ercErrors(diagnostics).length,
        warnings: ercWarnings(diagnostics).length,
        diagnostics,
      };
      revision = draft.netlistRevision;
    });
    bus.publish({
      kind: "event",
      type: "circuit.netlist.changed",
      source: "circuit",
      target: "*",
      payload: {
        revision,
        netlistId: canonical.object.id,
        schemaVersion: canonical.object.schema_version,
        sha256: canonical.sha256,
        erc: { errors: ercErrors(diagnostics).length, warnings: ercWarnings(diagnostics).length },
        reason,
      },
    });
    return { revision, diagnostics, canonical };
  }

  bus.register("circuit.netlist.replace.request", async (msg) => {
    const { netlist, baseRevision } = msg.payload;
    const validation = validateNetlist(netlist);
    if (!validation.ok) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.NETLIST_SCHEMA, "netlist failed schema validation", {
        details: { errors: validation.errors },
      });
    }
    const currentRevision = store.read("circuit").netlistRevision;
    if (baseRevision !== undefined && baseRevision !== null && baseRevision !== currentRevision) {
      throw new PlaygroundError(
        COMMAND_ERROR_CODES.REVISION_CONFLICT,
        `baseRevision ${baseRevision} does not match current revision ${currentRevision}`,
        { details: { currentRevision } },
      );
    }
    const diagnostics = runERC(netlist);
    const errors = ercErrors(diagnostics);
    if (errors.length > 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.ERC, "netlist failed electrical rules checks", {
        details: { diagnostics: errors },
      });
    }
    const previous = store.read("circuit").netlist;
    history.push(previous);
    if (history.length > HISTORY_LIMIT) history.shift();
    future.length = 0;
    const result = commit(netlist, "replace");
    return {
      revision: result.revision,
      netlistId: result.canonical.object.id,
      sha256: result.canonical.sha256,
      erc: { errors: 0, warnings: ercWarnings(result.diagnostics).length },
    };
  });

  function setSelection(ids) {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "selection must be an array of ids");
    }
    store.transaction("circuit", "circuit", (draft) => {
      draft.selection = [...ids];
    });
    bus.publish({
      kind: "event",
      type: "circuit.selection.changed",
      source: "circuit",
      target: "*",
      payload: { ids: [...ids] },
    });
    return { ids: [...ids] };
  }

  function setViewport(viewport) {
    store.transaction("circuit", "circuit", (draft) => {
      draft.viewport = { ...draft.viewport, ...viewport };
    });
    return store.read("circuit").viewport;
  }

  function undo() {
    const previous = history.pop();
    if (!previous) return null;
    future.push(store.read("circuit").netlist);
    return commit(previous, "undo");
  }

  function redo() {
    const next = future.pop();
    if (!next) return null;
    history.push(store.read("circuit").netlist);
    return commit(next, "redo");
  }

  function getNetlist() {
    return store.read("circuit").netlist;
  }

  function toBoardText(options) {
    return emitBoardText(getNetlist(), options);
  }

  function probeTargets() {
    return (getNetlist().probes ?? []).map((p) => ({ ...p }));
  }

  return {
    id: "circuit",
    setSelection,
    setViewport,
    undo,
    redo,
    getNetlist,
    toBoardText,
    probeTargets,
    canUndo: () => history.length > 0,
    canRedo: () => future.length > 0,
  };
}
