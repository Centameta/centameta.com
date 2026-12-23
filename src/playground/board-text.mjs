// Board-text emission contract (§7.4 of docs/PLAYGROUND_ARCHITECTURE.md).
//
//   toBoardText(netlist, options) -> { chipYaml, systemYaml }
//
// Pure, deterministic, dependency-free ESM (no Node builtins): the same
// canonical Circuit Netlist 1.0 document and options produce byte-identical
// board text. `chipYaml` is the pinned LabWired chip descriptor text from the
// catalog under ./chips/<chip>.json and is never generated; `systemYaml` is the
// LabWired system manifest with the inline cosim_models[].config.netlist_text
// SPICE subset. Constructs the emitter cannot express exactly fail with
// E_UNSUPPORTED_NETLIST before any engine call — never a silent approximation.

import {
  PlaygroundError,
  COMMAND_ERROR_CODES,
  validateNetlist,
  runERC,
  ercErrors,
  canonicalizeNetlistObject,
  isPlainObject,
} from "./contracts.mjs";
import { parseYaml } from "./session.mjs";
import stm32f401Chip from "./chips/stm32f401.json" with { type: "json" };

// ---------------------------------------------------------------------------
// Pinned chip catalog
// ---------------------------------------------------------------------------

/** Catalog id -> { id, yaml (descriptor text, verbatim), metadata (pad facts) }. */
const CHIP_CATALOG = Object.freeze({
  stm32f401: stm32f401Chip,
});

const DEFAULT_ANALOG_STEP_NS = 100000;
const DEFAULT_VDD = 3.3;
const GPIO_PIN_MAX = 15; // STM32 GPIO ports are 16 pins wide (0..15)
const DRIVEN_DIRECTIONS = new Set(["output", "bidirectional"]);
const NO_BRANCH_CURRENT_KINDS = new Set(["resistor", "capacitor", "switch"]);

const descriptorPortsCache = new Map();

function unsupported(message, details = {}) {
  return new PlaygroundError(COMMAND_ERROR_CODES.UNSUPPORTED_NETLIST, message, { details });
}

/** GPIO port letters the chip descriptor declares (`gpioa`, `gpiob`, ...). */
function descriptorGpioPorts(entry) {
  if (descriptorPortsCache.has(entry.id)) return descriptorPortsCache.get(entry.id);
  let ports = new Set();
  try {
    const parsed = parseYaml(entry.yaml);
    const peripherals = Array.isArray(parsed?.peripherals) ? parsed.peripherals : [];
    for (const peripheral of peripherals) {
      if (isPlainObject(peripheral) && peripheral.type === "gpio" && typeof peripheral.id === "string") {
        const match = peripheral.id.match(/^gpio([a-z])$/);
        if (match) ports.add(match[1]);
      }
    }
  } catch {
    ports = new Set();
  }
  descriptorPortsCache.set(entry.id, ports);
  return ports;
}

/** `PA5` -> { port: "a", pin: 5, pad: "pa5" }; null when it is not a P<port><n> pad. */
function parsePad(pin) {
  const match = /^[Pp]([A-Za-z])(0|[1-9]\d?)$/.exec(pin);
  if (!match) return null;
  const pinNumber = Number.parseInt(match[2], 10);
  if (!Number.isInteger(pinNumber) || pinNumber < 0 || pinNumber > GPIO_PIN_MAX) return null;
  const port = match[1].toLowerCase();
  return { port, pin: pinNumber, pad: `p${port}${pinNumber}` };
}

// ---------------------------------------------------------------------------
// SPICE subset formatting (§7.4 netlist_text)
// ---------------------------------------------------------------------------

/** SI number, exponent form outside [1e-3, 1e6) — deterministic bytes. */
export function spiceNumber(value) {
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e-3 && abs < 1e6) return String(value);
  return value.toExponential(6).replace(/e([+-])0*(\d)/, "e$1$2");
}

function elementName(component) {
  switch (component.kind) {
    case "resistor":
      return `R${component.id}`;
    case "capacitor":
      return `C${component.id}`;
    case "voltage_source":
      return `V${component.id}`;
    case "switch":
      return `S${component.id}`;
    case "diode":
      return `D${component.id}`;
    default:
      return `X${component.id}`;
  }
}

/**
 * Model-local input name for a netlist `switch` (§7.4):
 * `inputs: {sw_<id>: ui.<id>.closed}` and the SPICE `S` line's `<ctrl>`.
 */
export function switchInputChannel(componentId) {
  return `sw_${componentId}`;
}

// ---------------------------------------------------------------------------
// Emitter
// ---------------------------------------------------------------------------

/**
 * Emit LabWired board text (chip YAML + system manifest YAML) from a
 * canonical Circuit Netlist 1.0 document.
 *
 * @param {object} netlist Circuit Netlist 1.0 (canonicalized internally).
 * @param {object} [options]
 * @param {number} [options.analogStepNs=100000] Co-sim `step_ns` (positive integer).
 * @returns {{ chipYaml: string, systemYaml: string }}
 */
export function toBoardText(netlist, options = {}) {
  // 1. Preconditions, in the §7.4 table order, before any engine call.
  const validation = validateNetlist(netlist);
  if (!validation.ok) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.NETLIST_SCHEMA, "netlist failed schema validation", {
      details: { errors: validation.errors },
    });
  }
  const erc = ercErrors(runERC(netlist));
  if (erc.length > 0) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.ERC, "netlist failed electrical rules checks", {
      details: { diagnostics: erc },
    });
  }

  const canonical = canonicalizeNetlistObject(netlist);

  if (!isPlainObject(canonical.mcu)) {
    throw unsupported("netlist has no mcu section; board text needs a chip descriptor");
  }
  const chipEntry = CHIP_CATALOG[canonical.mcu.chip];
  if (!chipEntry) {
    throw unsupported(`mcu.chip "${canonical.mcu.chip}" is not in the pinned chip catalog`, {
      chip: canonical.mcu.chip,
      catalog: Object.keys(CHIP_CATALOG),
    });
  }
  const chipMeta = chipEntry.metadata;
  const gpioPorts = descriptorGpioPorts(chipEntry);
  const gpioComponents = canonical.components.filter((c) => c.kind === "mcu_gpio");
  const probes = canonical.probes;

  const analogStepNs = options.analogStepNs ?? DEFAULT_ANALOG_STEP_NS;
  if (!Number.isInteger(analogStepNs) || analogStepNs <= 0) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "options.analogStepNs must be a positive integer", {
      details: { analogStepNs: options.analogStepNs ?? null },
    });
  }

  // Pad resolution (same precondition row as the catalog lookup).
  for (const component of gpioComponents) {
    const pad = parsePad(component.pin);
    if (!pad || !gpioPorts.has(pad.port)) {
      throw unsupported(
        `mcu_gpio ${component.id} pin "${component.pin}" does not resolve to a GPIO pad in chip descriptor "${chipEntry.id}"`,
        { component: component.id, pin: component.pin },
      );
    }
  }

  const groundNets = canonical.nets.filter((n) => n.kind === "ground");
  if (groundNets.length > 1) {
    throw unsupported("more than one ground net would silently tie them at node 0", {
      groundNets: groundNets.map((n) => n.id),
    });
  }
  const groundId = groundNets[0].id;

  const powerNets = canonical.nets.filter((n) => n.kind === "power");
  const powerVoltages = [...new Set(powerNets.map((n) => n.voltage.value))];
  if (powerVoltages.length > 1) {
    throw unsupported("more than one distinct power rail voltage (the analog model has one vdd)", {
      voltages: powerVoltages,
    });
  }

  // Per-direction descriptor facts: analog_pins entry, gpio_output_ohms.
  for (const component of gpioComponents) {
    if (component.direction === "analog_input") {
      if (!isPlainObject(chipMeta.analog_pins?.[component.pin.toUpperCase()])) {
        throw unsupported(
          `analog_input pad ${component.pin} is not in chip descriptor "${chipEntry.id}" analog_pins`,
          { component: component.id, pin: component.pin },
        );
      }
    }
    if (DRIVEN_DIRECTIONS.has(component.direction) && !Number.isFinite(chipMeta.gpio_output_ohms)) {
      throw unsupported(
        `chip descriptor "${chipEntry.id}" lacks gpio_output_ohms for driven pad ${component.pin}`,
        { component: component.id, pin: component.pin },
      );
    }
  }

  for (const component of canonical.components) {
    if (component.kind === "diode" && component.forward_voltage !== undefined) {
      throw unsupported(
        `diode ${component.id} carries forward_voltage (no exact built-in diode card)`,
        { component: component.id },
      );
    }
  }

  const componentById = new Map(canonical.components.map((c) => [c.id, c]));
  for (const probe of probes) {
    if (probe.kind !== "current") continue;
    const target = componentById.get(probe.component);
    if (target && NO_BRANCH_CURRENT_KINDS.has(target.kind)) {
      throw unsupported(
        `current probe ${probe.id} targets ${target.kind} ${target.id} (no SPICE branch current)`,
        { probe: probe.id, component: target.id },
      );
    }
  }

  // A LabWired `adapter: analog` model refuses an empty config.probes map.
  const analogProbes = probes.filter((p) => p.kind === "net_voltage" || p.kind === "current");
  if (analogProbes.length === 0) {
    throw unsupported("netlist declares no net_voltage or current probe; an analog model needs at least one");
  }

  // 2. board_io + route maps (§7.4).
  const nodeOf = (netId) => (netId === groundId ? "0" : netId);
  const boardIo = [];
  const inputs = {};
  const outputs = {};
  const sources = {};

  for (const component of gpioComponents) {
    const { port, pin, pad } = parsePad(component.pin);
    const peripheral = `gpio${port}`;
    if (DRIVEN_DIRECTIONS.has(component.direction)) {
      boardIo.push({ id: component.id, kind: "led", peripheral, pin, signal: "output" });
      inputs[`drv_${pad}`] = `board.gpio_pad.${pad}`;
      inputs[`ctl_${pad}`] = `board.gpio_driven.${pad}`;
      sources[`drv_${pad}`] = `Vdrv_${pad}`;
      if (component.direction === "bidirectional") outputs[`in_${pad}`] = `board.gpio_in.${pad}`;
    } else if (component.direction === "input") {
      boardIo.push({ id: component.id, kind: "button", peripheral, pin, signal: "input" });
      outputs[`in_${pad}`] = `board.gpio_in.${pad}`;
    } else {
      const analogPin = chipMeta.analog_pins[component.pin.toUpperCase()];
      boardIo.push({
        id: component.id,
        kind: "adc_input",
        peripheral: analogPin.peripheral,
        pin: analogPin.channel,
        signal: "input",
      });
      const probe = probes.find((p) => p.kind === "net_voltage" && p.net === component.pins.pad);
      const alias = probe ? probe.id : `adc_${pad}`;
      outputs[alias] = `board.analog.${pad}_volts`;
    }
  }

  for (const component of canonical.components) {
    if (component.kind === "switch") {
      inputs[switchInputChannel(component.id)] = `ui.${component.id}.closed`;
    }
  }

  // 3. netlist_text: one line per non-mcu_gpio component in canonical id order,
  //    then the driven-pad Vdrv/Sdrv pairs in canonical mcu_gpio id order.
  const netlistLines = [];
  for (const component of canonical.components) {
    if (component.kind === "mcu_gpio") continue;
    const name = elementName(component);
    switch (component.kind) {
      case "resistor":
        netlistLines.push(
          `${name} ${nodeOf(component.pins.a)} ${nodeOf(component.pins.b)} ${spiceNumber(component.resistance.value)}`,
        );
        break;
      case "capacitor": {
        let line = `${name} ${nodeOf(component.pins.a)} ${nodeOf(component.pins.b)} ${spiceNumber(component.capacitance.value)}`;
        if (component.initial_voltage !== undefined) line += ` ic=${spiceNumber(component.initial_voltage.value)}`;
        netlistLines.push(line);
        break;
      }
      case "voltage_source":
        netlistLines.push(
          `${name} ${nodeOf(component.pins.pos)} ${nodeOf(component.pins.neg)} dc ${spiceNumber(component.voltage.value)}`,
        );
        break;
      case "switch":
        netlistLines.push(
          `${name} ${nodeOf(component.pins.a)} ${nodeOf(component.pins.b)} ${switchInputChannel(component.id)} ron=${spiceNumber(
            component.on_resistance?.value ?? 0.01,
          )} roff=${spiceNumber(component.off_resistance?.value ?? 1e12)}`,
        );
        break;
      case "diode":
        netlistLines.push(
          `${name} ${nodeOf(component.pins.anode)} ${nodeOf(component.pins.cathode)} ${component.model ?? "D"}`,
        );
        break;
      default:
        throw unsupported(`component kind "${component.kind}" has no board-text mapping`, { component: component.id });
    }
  }
  for (const component of gpioComponents) {
    if (!DRIVEN_DIRECTIONS.has(component.direction)) continue;
    const { pad } = parsePad(component.pin);
    netlistLines.push(`Vdrv_${pad} drv_${pad} 0 dc 0`);
    netlistLines.push(
      `Sdrv_${pad} drv_${pad} ${nodeOf(component.pins.pad)} ctl_${pad} ron=${spiceNumber(
        chipMeta.gpio_output_ohms,
      )} roff=1e12`,
    );
  }

  // 4. config.probes: net_voltage -> v(node), current -> i(element).
  //    gpio_level probes observe the board_io binding id and add no SPICE probe.
  const probeMap = {};
  for (const probe of probes) {
    if (probe.kind === "net_voltage") {
      probeMap[probe.id] = `v(${nodeOf(probe.net)})`;
    } else if (probe.kind === "current") {
      probeMap[probe.id] = `i(${elementName(componentById.get(probe.component))})`;
    }
  }

  const vdd = powerVoltages.length > 0 ? powerVoltages[0] : DEFAULT_VDD;
  const systemYaml = emitSystemManifest({
    name: canonical.id,
    chip: chipEntry.id,
    cpuHz: canonical.mcu.core_clock_hz !== chipMeta.cpu_hz ? canonical.mcu.core_clock_hz : null,
    boardIo,
    stepNs: analogStepNs,
    inputs,
    outputs,
    vdd,
    netlistText: `${netlistLines.join("\n")}\n`,
    probes: probeMap,
    sources,
  });

  return { chipYaml: chipEntry.yaml, systemYaml };
}

// ---------------------------------------------------------------------------
// Deterministic YAML rendering (2-space indent, trailing newline)
// ---------------------------------------------------------------------------

function sortedEntries(map) {
  return Object.entries(map).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function emitRouteMap(lines, key, indent, map) {
  const entries = sortedEntries(map);
  if (entries.length === 0) {
    lines.push(`${indent}${key}: {}`);
    return;
  }
  lines.push(`${indent}${key}:`);
  for (const [name, route] of entries) lines.push(`${indent}  ${name}: ${route}`);
}

function emitSystemManifest(manifest) {
  const lines = [];
  lines.push(`schema_version: "1.0"`);
  lines.push(`name: "${manifest.name}"`);
  lines.push(`chip: "${manifest.chip}"`);
  if (manifest.cpuHz !== null) lines.push(`cpu_hz: ${manifest.cpuHz}`);
  lines.push(`external_devices: []`);
  if (manifest.boardIo.length === 0) {
    lines.push(`board_io: []`);
  } else {
    lines.push(`board_io:`);
    for (const io of manifest.boardIo) {
      lines.push(`  - id: "${io.id}"`);
      lines.push(`    kind: ${io.kind}`);
      lines.push(`    peripheral: ${io.peripheral}`);
      lines.push(`    pin: ${io.pin}`);
      lines.push(`    signal: ${io.signal}`);
      lines.push(`    active_high: true`);
    }
  }
  lines.push(`cosim_models:`);
  lines.push(`  - id: "circuit"`);
  lines.push(`    adapter: "analog"`);
  lines.push(`    step_ns: ${manifest.stepNs}`);
  emitRouteMap(lines, "inputs", "    ", manifest.inputs);
  emitRouteMap(lines, "outputs", "    ", manifest.outputs);
  lines.push(`    config:`);
  lines.push(`      vdd: ${manifest.vdd}`);
  lines.push(`      netlist_text: |`);
  for (const line of manifest.netlistText.replace(/\n$/, "").split("\n")) {
    lines.push(`        ${line}`);
  }
  const probeEntries = sortedEntries(manifest.probes);
  if (probeEntries.length === 0) {
    lines.push(`      probes: {}`);
  } else {
    lines.push(`      probes:`);
    for (const [name, expr] of probeEntries) lines.push(`        ${name}: "${expr}"`);
  }
  emitRouteMap(lines, "sources", "      ", manifest.sources);
  return `${lines.join("\n")}\n`;
}
