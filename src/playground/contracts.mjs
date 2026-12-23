// Playground shared contracts: schema versions, pane ids, error taxonomy,
// Circuit Netlist 1.0 validation / ERC / canonicalization, and the reference
// projection to the LabWired system manifest (mock-adapter tests only; the
// real netlist-to-manifest adapter is not implemented and deferred, §7.4).
//
// Contract source: docs/PLAYGROUND_ARCHITECTURE.md (§6, §7, §16).
// Circuit Netlist 1.0 is the JSON projection/export contract of the LabWired
// board text (chip YAML + system manifest YAML), which is the simulation
// source of truth; the netlist is not a simulation input. nixy-edge
// `circuit-core` owns the authoritative schema/canonical JSON/ERC (no solver,
// no adapter); this module mirrors the blocking checks for browser/UI feedback.

import { sha256Hex } from "./hash.mjs";

export const SCHEMA_VERSION = "1.0";

export const PANE_IDS = Object.freeze([
  "circuit",
  "simulation",
  "code-editor",
  "edge-device",
  "server",
  "dashboard",
]);

/** Shell/runtime endpoints allowed as envelope source/target. */
export const ENDPOINT_IDS = Object.freeze(["shell", "runtime", ...PANE_IDS]);

export const ENVELOPE_KINDS = Object.freeze(["command", "event", "stream", "response"]);

export const ERROR_CODES = Object.freeze([
  "E_VALIDATION",
  "E_STATE",
  "E_ENGINE",
  "E_BUILD",
  "E_NETWORK",
  "E_LIMIT",
  "E_UNSUPPORTED",
  "E_INTERNAL",
]);

/** Stable command-level error codes used across panes. */
export const COMMAND_ERROR_CODES = Object.freeze({
  UNSUPPORTED_COMMAND: "UNSUPPORTED_COMMAND",
  VALIDATION: "E_VALIDATION",
  STATE: "E_STATE",
  LIMIT: "E_LIMIT",
  UNSUPPORTED: "E_UNSUPPORTED",
  NETWORK: "E_NETWORK",
  ENGINE: "E_ENGINE",
  BUILD: "E_BUILD",
  ERC: "E_ERC",
  NETLIST_SCHEMA: "E_NETLIST_SCHEMA",
  REVISION_CONFLICT: "E_REVISION_CONFLICT",
  ARTIFACT_TARGET_MISMATCH: "E_ARTIFACT_TARGET_MISMATCH",
  FILE_REVISION_CONFLICT: "E_FILE_REVISION_CONFLICT",
  UNKNOWN_DEVICE_COMMAND: "E_UNKNOWN_DEVICE_COMMAND",
  UNKNOWN_STREAM: "E_UNKNOWN_STREAM",
  SECRET_FIELD_REJECTED: "E_SECRET_FIELD_REJECTED",
  EXTERNAL_OPT_IN_REQUIRED: "E_EXTERNAL_OPT_IN_REQUIRED",
  RATE_LIMITED: "E_RATE_LIMITED",
  UNSUPPORTED_NETLIST: "E_UNSUPPORTED_NETLIST",
});

export class PlaygroundError extends Error {
  constructor(code, message, { retryable = false, details = {} } = {}) {
    super(message);
    this.name = "PlaygroundError";
    this.code = code;
    this.retryable = Boolean(retryable);
    this.details = details;
  }

  toPayload() {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details };
  }
}

export function errorPayload(code, message, options = {}) {
  return new PlaygroundError(code, message, options).toPayload();
}

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function normalizeNumber(value) {
  return Object.is(value, -0) ? 0 : value;
}

// ---------------------------------------------------------------------------
// Circuit Netlist 1.0 — schema constants (§7.3)
// ---------------------------------------------------------------------------

export const NETLIST_TOP_LEVEL_FIELDS = Object.freeze([
  "schema_version",
  "id",
  "title",
  "mcu",
  "components",
  "nets",
  "probes",
  "layout",
]);

export const COMPONENT_KINDS = Object.freeze([
  "resistor",
  "capacitor",
  "voltage_source",
  "switch",
  "diode",
  "mcu_gpio",
]);

export const COMPONENT_SPECS = Object.freeze({
  resistor: {
    required: ["resistance"],
    optional: [],
    pins: ["a", "b"],
  },
  capacitor: {
    required: ["capacitance"],
    optional: ["initial_voltage"],
    pins: ["a", "b"],
  },
  voltage_source: {
    required: ["voltage"],
    optional: [],
    pins: ["pos", "neg"],
  },
  switch: {
    required: ["closed"],
    optional: ["on_resistance", "off_resistance"],
    pins: ["a", "b"],
  },
  diode: {
    required: [],
    optional: ["forward_voltage", "model"],
    pins: ["anode", "cathode"],
  },
  mcu_gpio: {
    required: ["mcu", "pin", "direction"],
    optional: ["logic_voltage"],
    pins: ["pad"],
  },
});

export const MCU_DIRECTIONS = Object.freeze(["input", "output", "analog_input", "bidirectional"]);
export const NET_KINDS = Object.freeze(["ground", "power", "signal"]);
export const PROBE_KINDS = Object.freeze(["net_voltage", "gpio_level", "current"]);
export const NETLIST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ELEMENT_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

const UNIT_SPECS = Object.freeze({
  resistance: { unit: "ohm", positive: true },
  on_resistance: { unit: "ohm", nonNegative: true },
  off_resistance: { unit: "ohm", positive: true },
  capacitance: { unit: "F", positive: true },
  voltage: { unit: "V", nonNegative: true },
  initial_voltage: { unit: "V", nonNegative: true },
  forward_voltage: { unit: "V", nonNegative: true },
  logic_voltage: { unit: "V", positive: true },
});

function checkQuantity(value, spec, path, errors, { allowZero = false } = {}) {
  if (!isPlainObject(value)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path} must be a {value, unit} quantity object`, path });
    return null;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (key !== "value" && key !== "unit") {
      errors.push({ code: "E_UNKNOWN_FIELD", message: `${path}.${key} is not allowed`, path: `${path}.${key}` });
    }
  }
  if (!isFiniteNumber(value.value)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.value must be a finite number`, path: `${path}.value` });
    return null;
  }
  if (value.unit !== spec.unit) {
    errors.push({
      code: "E_INVALID_VALUE",
      message: `${path}.unit must be "${spec.unit}" (got ${JSON.stringify(value.unit)})`,
      path: `${path}.unit`,
    });
  }
  if (spec.positive && !(value.value > 0)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.value must be > 0`, path: `${path}.value` });
    return null;
  }
  if (spec.nonNegative && !(value.value >= 0)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.value must be >= 0`, path: `${path}.value` });
    return null;
  }
  if (allowZero && value.value === 0) return normalizeNumber(value.value);
  return normalizeNumber(value.value);
}

/** Validate the Circuit Netlist 1.0 shape. Returns structured validation errors. */
export function validateNetlist(netlist) {
  const errors = [];
  const push = (code, message, path) => errors.push({ code, message, path });

  if (!isPlainObject(netlist)) {
    push("E_VALIDATION", "netlist must be an object", "");
    return { ok: false, errors };
  }

  for (const key of Object.keys(netlist)) {
    if (!NETLIST_TOP_LEVEL_FIELDS.includes(key)) {
      push("E_UNKNOWN_FIELD", `unknown top-level field "${key}"`, key);
    }
  }

  if (netlist.schema_version !== SCHEMA_VERSION) {
    push("E_SCHEMA_VERSION", `schema_version must be "${SCHEMA_VERSION}"`, "schema_version");
  }
  if (typeof netlist.id !== "string" || !NETLIST_ID_PATTERN.test(netlist.id)) {
    push("E_INVALID_ID", "id must match ^[a-z0-9][a-z0-9-]{0,63}$", "id");
  }
  if (netlist.title !== undefined) {
    if (typeof netlist.title !== "string" || netlist.title.length > 120) {
      push("E_INVALID_VALUE", "title must be a string of at most 120 chars", "title");
    }
  }

  if (netlist.mcu !== undefined) {
    const mcu = netlist.mcu;
    if (!isPlainObject(mcu)) {
      push("E_INVALID_VALUE", "mcu must be an object", "mcu");
    } else {
      for (const key of Object.keys(mcu)) {
        if (!["id", "chip", "core_clock_hz"].includes(key)) {
          push("E_UNKNOWN_FIELD", `mcu.${key} is not allowed`, `mcu.${key}`);
        }
      }
      if (typeof mcu.id !== "string" || !ELEMENT_ID_PATTERN.test(mcu.id)) {
        push("E_INVALID_ID", "mcu.id is invalid", "mcu.id");
      }
      if (typeof mcu.chip !== "string" || mcu.chip.length === 0 || mcu.chip.length > 64) {
        push("E_INVALID_VALUE", "mcu.chip must be a non-empty string", "mcu.chip");
      }
      if (!Number.isInteger(mcu.core_clock_hz) || mcu.core_clock_hz <= 0) {
        push("E_INVALID_VALUE", "mcu.core_clock_hz must be a positive integer", "mcu.core_clock_hz");
      }
    }
  }

  if (!Array.isArray(netlist.components) || netlist.components.length === 0) {
    push("E_INVALID_VALUE", "components must be a non-empty array", "components");
  } else {
    netlist.components.forEach((component, index) => {
      validateComponent(component, `components[${index}]`, errors);
    });
  }

  if (!Array.isArray(netlist.nets) || netlist.nets.length === 0) {
    push("E_INVALID_VALUE", "nets must be a non-empty array", "nets");
  } else {
    netlist.nets.forEach((net, index) => validateNet(net, `nets[${index}]`, errors));
  }

  if (netlist.probes !== undefined) {
    if (!Array.isArray(netlist.probes)) {
      push("E_INVALID_VALUE", "probes must be an array", "probes");
    } else {
      netlist.probes.forEach((probe, index) => validateProbe(probe, `probes[${index}]`, errors));
    }
  }

  if (netlist.layout !== undefined) {
    if (!isPlainObject(netlist.layout)) {
      push("E_INVALID_VALUE", "layout must be an object", "layout");
    } else {
      for (const [id, pos] of Object.entries(netlist.layout)) {
        if (!isPlainObject(pos)) {
          push("E_INVALID_VALUE", `layout.${id} must be an object`, `layout.${id}`);
          continue;
        }
        for (const key of Object.keys(pos)) {
          if (!["x", "y", "rotation"].includes(key)) {
            push("E_UNKNOWN_FIELD", `layout.${id}.${key} is not allowed`, `layout.${id}.${key}`);
          }
        }
        if (!isFiniteNumber(pos.x) || !isFiniteNumber(pos.y)) {
          push("E_INVALID_VALUE", `layout.${id} requires finite x and y`, `layout.${id}`);
        }
        if (pos.rotation !== undefined && !isFiniteNumber(pos.rotation)) {
          push("E_INVALID_VALUE", `layout.${id}.rotation must be a finite number`, `layout.${id}.rotation`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function validateComponent(component, path, errors) {
  if (!isPlainObject(component)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path} must be an object`, path });
    return;
  }
  if (typeof component.id !== "string" || !ELEMENT_ID_PATTERN.test(component.id)) {
    errors.push({ code: "E_INVALID_ID", message: `${path}.id is invalid`, path: `${path}.id` });
  }
  const spec = COMPONENT_SPECS[component.kind];
  if (!spec) {
    errors.push({
      code: "E_UNKNOWN_KIND",
      message: `${path}.kind must be one of ${COMPONENT_KINDS.join(", ")}`,
      path: `${path}.kind`,
    });
    return;
  }
  const allowed = new Set(["id", "kind", "pins", ...spec.required, ...spec.optional]);
  for (const key of Object.keys(component)) {
    if (!allowed.has(key)) {
      errors.push({ code: "E_UNKNOWN_FIELD", message: `${path}.${key} is not allowed`, path: `${path}.${key}` });
    }
  }
  for (const field of spec.required) {
    if (component[field] === undefined) {
      errors.push({ code: "E_INVALID_VALUE", message: `${path}.${field} is required`, path: `${path}.${field}` });
    }
  }
  for (const field of spec.optional) {
    if (component[field] === undefined) continue;
    if (field === "model") {
      if (typeof component[field] !== "string" || component[field].length === 0) {
        errors.push({ code: "E_INVALID_VALUE", message: `${path}.model must be a non-empty string`, path: `${path}.model` });
      }
      continue;
    }
    const unitSpec = UNIT_SPECS[field];
    if (unitSpec) {
      checkQuantity(component[field], unitSpec, `${path}.${field}`, errors, {
        allowZero: field === "on_resistance",
      });
    }
  }
  for (const field of spec.required) {
    const unitSpec = UNIT_SPECS[field];
    if (unitSpec && component[field] !== undefined) {
      checkQuantity(component[field], unitSpec, `${path}.${field}`, errors);
    }
  }
  if (component.kind === "switch" && typeof component.closed !== "boolean") {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.closed must be a boolean`, path: `${path}.closed` });
  }
  if (component.kind === "mcu_gpio") {
    if (typeof component.mcu !== "string" || component.mcu.length === 0) {
      errors.push({ code: "E_INVALID_VALUE", message: `${path}.mcu must be a string`, path: `${path}.mcu` });
    }
    if (typeof component.pin !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(component.pin)) {
      errors.push({ code: "E_INVALID_VALUE", message: `${path}.pin must be a pin name`, path: `${path}.pin` });
    }
    if (!MCU_DIRECTIONS.includes(component.direction)) {
      errors.push({
        code: "E_INVALID_VALUE",
        message: `${path}.direction must be one of ${MCU_DIRECTIONS.join(", ")}`,
        path: `${path}.direction`,
      });
    }
  }
  if (!isPlainObject(component.pins)) {
    errors.push({ code: "E_INVALID_PINS", message: `${path}.pins must be an object`, path: `${path}.pins` });
    return;
  }
  const pinNames = Object.keys(component.pins);
  if (pinNames.length !== spec.pins.length || !spec.pins.every((p) => pinNames.includes(p))) {
    errors.push({
      code: "E_INVALID_PINS",
      message: `${path}.pins must be exactly {${spec.pins.join(", ")}}`,
      path: `${path}.pins`,
    });
  }
  for (const [pin, netId] of Object.entries(component.pins)) {
    if (typeof netId !== "string" || netId.length === 0) {
      errors.push({ code: "E_INVALID_PINS", message: `${path}.pins.${pin} must be a net id`, path: `${path}.pins.${pin}` });
    }
  }
}

function validateNet(net, path, errors) {
  if (!isPlainObject(net)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path} must be an object`, path });
    return;
  }
  if (typeof net.id !== "string" || !ELEMENT_ID_PATTERN.test(net.id)) {
    errors.push({ code: "E_INVALID_ID", message: `${path}.id is invalid`, path: `${path}.id` });
  }
  if (!NET_KINDS.includes(net.kind)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.kind must be ground|power|signal`, path: `${path}.kind` });
  }
  for (const key of Object.keys(net)) {
    if (!["id", "kind", "voltage"].includes(key)) {
      errors.push({ code: "E_UNKNOWN_FIELD", message: `${path}.${key} is not allowed`, path: `${path}.${key}` });
    }
  }
  if (net.kind === "power") {
    if (net.voltage === undefined) {
      errors.push({ code: "E_INVALID_VALUE", message: `${path}.voltage is required for power nets`, path: `${path}.voltage` });
    } else {
      checkQuantity(net.voltage, { unit: "V", positive: true }, `${path}.voltage`, errors);
    }
  } else if (net.voltage !== undefined) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.voltage is only allowed on power nets`, path: `${path}.voltage` });
  }
}

function validateProbe(probe, path, errors) {
  if (!isPlainObject(probe)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path} must be an object`, path });
    return;
  }
  if (typeof probe.id !== "string" || !ELEMENT_ID_PATTERN.test(probe.id)) {
    errors.push({ code: "E_INVALID_ID", message: `${path}.id is invalid`, path: `${path}.id` });
  }
  if (!PROBE_KINDS.includes(probe.kind)) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.kind must be net_voltage|gpio_level|current`, path: `${path}.kind` });
    return;
  }
  const expectedUnit = probe.kind === "net_voltage" ? "V" : probe.kind === "gpio_level" ? "logic" : "A";
  if (probe.unit !== expectedUnit) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.unit must be "${expectedUnit}"`, path: `${path}.unit` });
  }
  const allowed = probe.kind === "net_voltage" ? ["id", "kind", "net", "unit"] : ["id", "kind", "component", "unit"];
  for (const key of Object.keys(probe)) {
    if (!allowed.includes(key)) {
      errors.push({ code: "E_UNKNOWN_FIELD", message: `${path}.${key} is not allowed`, path: `${path}.${key}` });
    }
  }
  const targetField = probe.kind === "net_voltage" ? "net" : "component";
  if (typeof probe[targetField] !== "string" || probe[targetField].length === 0) {
    errors.push({ code: "E_INVALID_VALUE", message: `${path}.${targetField} is required`, path: `${path}.${targetField}` });
  }
}

// ---------------------------------------------------------------------------
// Electrical rules checks (§7.3.6)
// ---------------------------------------------------------------------------

function diag(severity, code, message, refs = {}) {
  return { severity, code, message, ...refs };
}

/** Run the scaffold ERC over a netlist; returns diagnostics array. */
export function runERC(netlist) {
  const diagnostics = [];
  if (!isPlainObject(netlist)) {
    return [diag("error", "E_INVALID_VALUE", "netlist is not an object")];
  }
  const components = Array.isArray(netlist.components) ? netlist.components : [];
  const nets = Array.isArray(netlist.nets) ? netlist.nets : [];
  const probes = Array.isArray(netlist.probes) ? netlist.probes : [];

  // Duplicate ids across all id-bearing collections.
  const seen = new Map();
  const registerId = (id, where, refs) => {
    if (typeof id !== "string") return;
    if (seen.has(id)) {
      diagnostics.push(diag("error", "E_DUPLICATE_ID", `duplicate id "${id}" (${where} and ${seen.get(id)})`, refs));
    } else {
      seen.set(id, where);
    }
  };
  for (const c of components) registerId(c?.id, "component", { element_id: c?.id });
  for (const n of nets) registerId(n?.id, "net", { net_id: n?.id });
  for (const p of probes) registerId(p?.id, "probe", { element_id: p?.id });

  const netById = new Map();
  for (const n of nets) {
    if (isPlainObject(n) && typeof n.id === "string" && !netById.has(n.id)) netById.set(n.id, n);
  }
  const componentById = new Map();
  for (const c of components) {
    if (isPlainObject(c) && typeof c.id === "string" && !componentById.has(c.id)) componentById.set(c.id, c);
  }

  // Connectivity: net id -> [{componentId, pin}]
  const netPins = new Map();
  for (const id of netById.keys()) netPins.set(id, []);
  for (const c of components) {
    if (!isPlainObject(c) || !isPlainObject(c.pins)) continue;
    for (const [pin, netId] of Object.entries(c.pins)) {
      if (typeof netId !== "string") continue;
      if (!netById.has(netId)) {
        diagnostics.push(
          diag("error", "E_UNKNOWN_NET", `${c.id}.${pin} references undeclared net "${netId}"`, {
            element_id: c.id,
            net_id: netId,
          }),
        );
        continue;
      }
      netPins.get(netId).push({ componentId: c.id, pin });
    }
  }

  for (const net of netById.values()) {
    const pins = netPins.get(net.id) ?? [];
    if (pins.length === 0) {
      diagnostics.push(diag("error", "E_EMPTY_NET", `net "${net.id}" has no connected pins`, { net_id: net.id }));
    } else if (net.kind === "signal" && pins.length < 2) {
      diagnostics.push(
        diag("error", "E_DANGLING_NET", `signal net "${net.id}" has ${pins.length} pin(s); at least 2 required`, {
          net_id: net.id,
        }),
      );
    }
  }

  const groundNets = [...netById.values()].filter((n) => n.kind === "ground");
  if (groundNets.length === 0) {
    diagnostics.push(diag("error", "E_MISSING_GROUND", "netlist has no ground net"));
  } else if (groundNets.every((n) => (netPins.get(n.id) ?? []).length === 0)) {
    diagnostics.push(diag("error", "E_MISSING_GROUND", "ground net is not connected to any component pin", { net_id: groundNets[0].id }));
  }

  // MCU references.
  const mcu = isPlainObject(netlist.mcu) ? netlist.mcu : null;
  for (const c of components) {
    if (!isPlainObject(c) || c.kind !== "mcu_gpio") continue;
    if (!mcu || c.mcu !== mcu.id) {
      diagnostics.push(
        diag("error", "E_UNKNOWN_MCU", `${c.id} references unknown mcu "${c.mcu}"`, { element_id: c.id }),
      );
    }
  }

  // Component value checks (mirrors schema rules with ERC codes).
  for (const c of components) {
    if (!isPlainObject(c)) continue;
    const spec = COMPONENT_SPECS[c.kind];
    if (!spec) {
      diagnostics.push(diag("error", "E_INVALID_VALUE", `${c.id} has unknown kind "${c.kind}"`, { element_id: c.id }));
      continue;
    }
    for (const field of [...spec.required, ...spec.optional]) {
      if (c[field] === undefined) {
        if (spec.required.includes(field) && UNIT_SPECS[field]) {
          diagnostics.push(
            diag("error", "E_INVALID_VALUE", `${c.id}.${field} is required`, { element_id: c.id }),
          );
        }
        continue;
      }
      if (field === "model" || field === "closed" || field === "mcu" || field === "pin" || field === "direction") continue;
      const unitSpec = UNIT_SPECS[field];
      if (!unitSpec) continue;
      const errs = [];
      checkQuantity(c[field], unitSpec, `${c.id}.${field}`, errs, { allowZero: field === "on_resistance" });
      for (const err of errs) {
        diagnostics.push(diag("error", "E_INVALID_VALUE", err.message, { element_id: c.id }));
      }
    }
  }

  // Probe targets.
  const probeSeen = new Map();
  for (const p of probes) {
    if (!isPlainObject(p)) continue;
    if (p.kind === "net_voltage") {
      if (!netById.has(p.net)) {
        diagnostics.push(
          diag("error", "E_UNKNOWN_PROBE_TARGET", `probe "${p.id}" references unknown net "${p.net}"`, { element_id: p.id }),
        );
      }
    } else {
      const target = componentById.get(p.component);
      if (!target) {
        diagnostics.push(
          diag("error", "E_UNKNOWN_PROBE_TARGET", `probe "${p.id}" references unknown component "${p.component}"`, {
            element_id: p.id,
          }),
        );
      } else if (p.kind === "gpio_level" && target.kind !== "mcu_gpio") {
        diagnostics.push(
          diag("error", "E_UNKNOWN_PROBE_TARGET", `gpio_level probe "${p.id}" must target an mcu_gpio component`, {
            element_id: p.id,
          }),
        );
      } else if (p.kind === "current" && !["resistor", "capacitor", "voltage_source", "switch", "diode"].includes(target.kind)) {
        diagnostics.push(
          diag("error", "E_UNKNOWN_PROBE_TARGET", `current probe "${p.id}" must target a two-terminal component`, {
            element_id: p.id,
          }),
        );
      }
    }
    const key = `${p.kind}:${p.net ?? p.component}`;
    if (probeSeen.has(key)) {
      diagnostics.push(
        diag("warning", "E_DUPLICATE_PROBE", `probe "${p.id}" duplicates target of "${probeSeen.get(key)}"`, { element_id: p.id }),
      );
    } else {
      probeSeen.set(key, p.id);
    }
  }

  // Voltage source conflicts.
  const sources = components.filter((c) => isPlainObject(c) && c.kind === "voltage_source");
  const pairKey = (a, b) => [a, b].sort().join("|");
  const sourceByPair = new Map();
  for (const src of sources) {
    if (!isPlainObject(src.pins)) continue;
    const { pos, neg } = src.pins;
    const key = pairKey(pos, neg);
    const value = src.voltage?.value;
    if (sourceByPair.has(key)) {
      const prev = sourceByPair.get(key);
      if (prev.value !== value || prev.pos !== pos || prev.neg !== neg) {
        diagnostics.push(
          diag("error", "E_VOLTAGE_SOURCE_CONFLICT", `${src.id} conflicts with ${prev.id} across nets "${pos}" and "${neg}"`, {
            element_id: src.id,
          }),
        );
      }
    } else {
      sourceByPair.set(key, { id: src.id, value, pos, neg });
    }
    // Source spanning power rail and ground must match the rail's nominal voltage.
    const posNet = netById.get(pos);
    const negNet = netById.get(neg);
    const rail = posNet?.kind === "power" ? posNet : negNet?.kind === "power" ? negNet : null;
    const other = rail === posNet ? negNet : posNet;
    if (rail && other?.kind === "ground" && rail.voltage && isFiniteNumber(value)) {
      const railValue = rail.voltage.value;
      const expected = rail === posNet ? railValue : -railValue;
      if (Math.abs(value - expected) > 1e-9) {
        diagnostics.push(
          diag("error", "E_VOLTAGE_SOURCE_CONFLICT", `${src.id} (${value} V) disagrees with power rail "${rail.id}" (${railValue} V)`, {
            element_id: src.id,
            net_id: rail.id,
          }),
        );
      }
    }
  }

  // Power-to-ground shorts through zero-resistance elements.
  const powerNets = [...netById.values()].filter((n) => n.kind === "power");
  const groundIds = new Set(groundNets.map((n) => n.id));
  for (const c of components) {
    if (!isPlainObject(c) || !isPlainObject(c.pins)) continue;
    let zeroResistance = false;
    if (c.kind === "switch" && c.closed === true) {
      const onR = c.on_resistance?.value ?? 0.01;
      zeroResistance = onR === 0;
    } else if (c.kind === "resistor" && c.resistance?.value === 0) {
      zeroResistance = true;
    }
    if (!zeroResistance) continue;
    const pinNets = Object.values(c.pins);
    const touchesPower = pinNets.some((n) => powerNets.some((p) => p.id === n));
    const touchesGround = pinNets.some((n) => groundIds.has(n));
    if (touchesPower && touchesGround) {
      diagnostics.push(
        diag("error", "E_POWER_GROUND_SHORT", `${c.id} creates a zero-resistance path between power and ground`, {
          element_id: c.id,
        }),
      );
    }
  }

  // Advisory: component not connected to any signal net.
  for (const c of components) {
    if (!isPlainObject(c) || !isPlainObject(c.pins)) continue;
    const touchesSignal = Object.values(c.pins).some((n) => netById.get(n)?.kind === "signal");
    if (!touchesSignal && c.kind !== "mcu_gpio") {
      diagnostics.push(
        diag("warning", "W_UNUSED_COMPONENT", `${c.id} is not connected to any signal net`, { element_id: c.id }),
      );
    }
  }

  return diagnostics;
}

export function ercErrors(diagnostics) {
  return diagnostics.filter((d) => d.severity === "error");
}

export function ercWarnings(diagnostics) {
  return diagnostics.filter((d) => d.severity === "warning");
}

// ---------------------------------------------------------------------------
// Canonical serialization (§7.3.5)
// ---------------------------------------------------------------------------

function canonicalQuantity(q) {
  return { value: normalizeNumber(q.value), unit: q.unit };
}

function canonicalPins(pins, order) {
  const out = {};
  for (const pin of order) out[pin] = pins[pin];
  return out;
}

function canonicalComponent(c) {
  const spec = COMPONENT_SPECS[c.kind];
  const out = { id: c.id, kind: c.kind };
  const fieldOrder = {
    resistor: ["resistance"],
    capacitor: ["capacitance", "initial_voltage"],
    voltage_source: ["voltage"],
    switch: ["closed", "on_resistance", "off_resistance"],
    diode: ["forward_voltage", "model"],
    mcu_gpio: ["mcu", "pin", "direction", "logic_voltage"],
  }[c.kind];
  for (const field of fieldOrder ?? []) {
    const value = c[field];
    if (value === undefined) continue;
    if (UNIT_SPECS[field]) out[field] = canonicalQuantity(value);
    else if (typeof value === "number") out[field] = normalizeNumber(value);
    else out[field] = value;
  }
  out.pins = canonicalPins(c.pins, spec.pins);
  return out;
}

function canonicalNet(n) {
  const out = { id: n.id, kind: n.kind };
  if (n.voltage !== undefined) out.voltage = canonicalQuantity(n.voltage);
  return out;
}

function canonicalProbe(p) {
  const out = { id: p.id, kind: p.kind };
  if (p.kind === "net_voltage") out.net = p.net;
  else out.component = p.component;
  out.unit = p.unit;
  return out;
}

function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Build the canonical netlist object (field order, sorted arrays/keys, -0 normalized). */
export function canonicalizeNetlistObject(netlist) {
  const out = { schema_version: SCHEMA_VERSION, id: netlist.id };
  if (netlist.title !== undefined) out.title = netlist.title;
  if (netlist.mcu !== undefined) {
    out.mcu = {
      id: netlist.mcu.id,
      chip: netlist.mcu.chip,
      core_clock_hz: netlist.mcu.core_clock_hz,
    };
  }
  out.components = [...netlist.components].map(canonicalComponent).sort(byId);
  out.nets = [...netlist.nets].map(canonicalNet).sort(byId);
  out.probes = [...(netlist.probes ?? [])].map(canonicalProbe).sort(byId);
  if (netlist.layout !== undefined) {
    const layout = {};
    for (const key of Object.keys(netlist.layout).sort()) {
      const pos = netlist.layout[key];
      const entry = { x: normalizeNumber(pos.x), y: normalizeNumber(pos.y) };
      if (pos.rotation !== undefined) entry.rotation = normalizeNumber(pos.rotation);
      layout[key] = entry;
    }
    out.layout = layout;
  }
  return out;
}

/** Canonical JSON string (2-space indent, trailing newline) plus digest. */
export function canonicalizeNetlist(netlist) {
  const object = canonicalizeNetlistObject(netlist);
  const json = `${JSON.stringify(object, null, 2)}\n`;
  return { object, json, sha256: sha256Hex(json) };
}

// ---------------------------------------------------------------------------
// Reference LabWired system manifest projection (§7.4 — adapter deferred)
// ---------------------------------------------------------------------------

function spiceNumber(value) {
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e-3 && abs < 1e6) return String(value);
  return value.toExponential(6).replace(/e([+-])0*(\d)/, "e$1$2");
}

/**
 * Reference projection of a netlist into the LabWired system manifest shape
 * (mock-adapter tests only; the real netlist-to-manifest adapter is not
 * implemented and deferred, §7.4 — the board text is the simulation source of
 * truth and the netlist is its lossy JSON projection). Never touches the
 * labwired repository. Throws PlaygroundError with E_UNSUPPORTED_NETLIST for
 * combinations the analog adapter cannot express.
 */
export function netlistToLabwiredManifest(netlist) {
  const validation = validateNetlist(netlist);
  if (!validation.ok) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.NETLIST_SCHEMA, "netlist failed schema validation", {
      details: { errors: validation.errors },
    });
  }
  const errors = ercErrors(runERC(netlist));
  if (errors.length > 0) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.ERC, "netlist failed electrical rules checks", {
      details: { diagnostics: errors },
    });
  }
  if (!netlist.mcu) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED_NETLIST, "analog co-simulation requires an mcu section");
  }
  const groundIds = new Set(netlist.nets.filter((n) => n.kind === "ground").map((n) => n.id));
  const nodeName = (netId) => (groundIds.has(netId) ? "0" : netId);

  const lines = [`* playground netlist ${netlist.id}`];
  for (const c of netlist.components) {
    switch (c.kind) {
      case "resistor":
        lines.push(`${c.id} ${nodeName(c.pins.a)} ${nodeName(c.pins.b)} ${spiceNumber(c.resistance.value)}`);
        break;
      case "capacitor":
        lines.push(`${c.id} ${nodeName(c.pins.a)} ${nodeName(c.pins.b)} ${spiceNumber(c.capacitance.value)}`);
        break;
      case "voltage_source":
        lines.push(`${c.id} ${nodeName(c.pins.pos)} ${nodeName(c.pins.neg)} ${spiceNumber(c.voltage.value)}`);
        break;
      case "switch":
        lines.push(
          `${c.id} ${nodeName(c.pins.a)} ${nodeName(c.pins.b)} ${c.closed ? "1" : "0"} ${spiceNumber(c.on_resistance?.value ?? 0.01)} ${spiceNumber(c.off_resistance?.value ?? 1e12)}`,
        );
        break;
      case "diode":
        lines.push(
          `${c.id} ${nodeName(c.pins.anode)} ${nodeName(c.pins.cathode)} ${c.model ?? "DEFAULT"} ${spiceNumber(c.forward_voltage?.value ?? 0.7)}`,
        );
        break;
      case "mcu_gpio":
        break;
      default:
        throw new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED_NETLIST, `component kind "${c.kind}" has no labwired adapter`);
    }
  }

  const boardIo = netlist.components
    .filter((c) => c.kind === "mcu_gpio")
    .map((c) => ({
      id: c.id,
      kind: "gpio",
      peripheral: "gpio",
      pin: c.pin,
      signal: c.pins.pad,
      active_high: true,
    }));

  const sources = netlist.components
    .filter((c) => c.kind === "mcu_gpio" && ["output", "bidirectional"].includes(c.direction))
    .map((c) => ({ pin: c.pin, net: c.pins.pad, component: c.id }));
  const outputs = netlist.components
    .filter((c) => c.kind === "mcu_gpio" && c.direction === "analog_input")
    .map((c) => ({ pin: c.pin, net: c.pins.pad, component: c.id }));

  return {
    schema_version: SCHEMA_VERSION,
    chip: netlist.mcu.chip,
    core_clock_hz: netlist.mcu.core_clock_hz,
    board_io: boardIo,
    cosim_models: [
      {
        adapter: "analog",
        config: {
          netlist_text: `${lines.join("\n")}\n`,
          sources,
          outputs,
          probes: (netlist.probes ?? []).map((p) => ({
            id: p.id,
            kind: p.kind,
            target: p.net ?? p.component,
            unit: p.unit,
          })),
        },
      },
    ],
  };
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}
