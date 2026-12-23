// DOM rendering for the read-only three-panel playground page.
//
// Takes the derived panels from `session.mjs` and fills the three panel slots
// with text-only nodes (`textContent`, never raw HTML strings). Registers no
// event listeners, creates no buttons or editable fields, and performs no
// network requests: every value comes from the already-loaded session text.

import { downsample } from "./session.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(doc, tag, attrs = {}) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function heading(doc, tag, text) {
  return el(doc, tag, "section-heading", text);
}

function kvList(doc, pairs) {
  const dl = el(doc, "dl", "kv");
  for (const [key, value] of pairs) {
    dl.append(el(doc, "dt", null, key), el(doc, "dd", null, value === null || value === undefined ? "—" : value));
  }
  return dl;
}

function table(doc, headers, rows) {
  const tbl = el(doc, "table", "data-table");
  const thead = el(doc, "thead");
  const headRow = el(doc, "tr");
  for (const header of headers) headRow.append(el(doc, "th", null, header));
  thead.append(headRow);
  const tbody = el(doc, "tbody");
  for (const row of rows) {
    const tr = el(doc, "tr");
    for (const cell of row) tr.append(el(doc, "td", null, cell === null || cell === undefined ? "—" : cell));
    tbody.append(tr);
  }
  tbl.append(thead, tbody);
  return tbl;
}

function errorBlock(doc, messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  const box = el(doc, "div", "error-block");
  for (const message of list) box.append(el(doc, "pre", "parse-error", message));
  return box;
}

export function formatInline(value) {
  if (value === null || value === undefined) return "—";
  if (Array.isArray(value)) return `[${value.map((item) => formatInline(item)).join(", ")}]`;
  if (typeof value === "object") {
    const parts = Object.entries(value).map(([key, inner]) => `${key}: ${formatInline(inner)}`);
    return `{${parts.join(", ")}}`;
  }
  return String(value);
}

export function formatNumber(value) {
  if (value === null || value === undefined) return "—";
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  return String(Number(value.toPrecision(8)));
}

export function formatTimeNs(ns) {
  if (typeof ns !== "number" || !Number.isFinite(ns)) return "—";
  if (Math.abs(ns) >= 1e6) return `${formatNumber(ns / 1e6)} ms`;
  if (Math.abs(ns) >= 1e3) return `${formatNumber(ns / 1e3)} µs`;
  return `${formatNumber(ns)} ns`;
}

export function formatHex(value) {
  return typeof value === "number" ? `0x${value.toString(16)}` : "—";
}

// ---------------------------------------------------------------------------
// Terminal panel
// ---------------------------------------------------------------------------

function renderTerminal(slot, lines, sessionErrors, doc) {
  slot.replaceChildren();
  if (sessionErrors.length > 0) {
    slot.append(errorBlock(doc, sessionErrors.map((err) => `line ${err.line}: ${err.message}`)));
  }
  if (lines.length === 0) {
    slot.append(el(doc, "p", "empty", "No terminal records in this session."));
    return;
  }
  const list = el(doc, "ol", "terminal-lines");
  for (const line of lines) {
    const item = el(doc, "li", "terminal-line");
    item.append(el(doc, "span", "seq", line.seq), el(doc, "span", "line-text", line.text));
    list.append(item);
  }
  slot.append(list);
}

// ---------------------------------------------------------------------------
// Circuit panel
// ---------------------------------------------------------------------------

function renderCircuit(slot, circuit, doc) {
  slot.replaceChildren();

  if (circuit.errors.length > 0) {
    slot.append(errorBlock(doc, circuit.errors.map((err) => `${err.path ? `${err.path}: ` : ""}${err.message}`)));
  }

  slot.append(heading(doc, "h3", "MCU"));
  if (circuit.mcu) {
    slot.append(
      kvList(doc, [
        ["name", circuit.mcu.name],
        ["arch", circuit.mcu.arch],
        ["core", circuit.mcu.core],
        ["source", `${circuit.mcu.path} (seq ${circuit.mcu.seq})`],
      ]),
    );
  } else {
    slot.append(el(doc, "p", "empty", "No chip file in this session."));
  }

  slot.append(heading(doc, "h3", "Board files"));
  if (circuit.files.length === 0) {
    slot.append(el(doc, "p", "empty", "No board files in this session yet."));
  } else {
    for (const file of circuit.files) {
      const entry = el(doc, "div", "board-file");
      const head = el(doc, "p", "board-file-head");
      head.append(
        el(doc, "span", `badge badge-${file.role}`, file.role),
        el(doc, "code", null, file.path),
        el(doc, "span", "muted", `seq ${file.seq}`),
      );
      entry.append(head);
      if (file.error) {
        entry.append(el(doc, "pre", "parse-error", file.error));
        if (file.raw) entry.append(el(doc, "pre", "raw-file", file.raw));
      }
      slot.append(entry);
    }
  }

  slot.append(heading(doc, "h3", "Board I/O"));
  if (circuit.boardIo.length === 0) {
    slot.append(el(doc, "p", "empty", "No board_io entries."));
  } else {
    slot.append(
      table(
        doc,
        ["id", "kind", "peripheral", "pin", "signal", "active"],
        circuit.boardIo.map((io) => [
          io.id,
          io.kind,
          io.peripheral,
          io.pin,
          io.signal,
          io.activeHigh === null ? "—" : io.activeHigh ? "high" : "low",
        ]),
      ),
    );
  }

  slot.append(heading(doc, "h3", "External devices"));
  if (circuit.externalDevices.length === 0) {
    slot.append(el(doc, "p", "empty", "No external_devices entries."));
  } else {
    const list = el(doc, "ul", "plain-list");
    for (const device of circuit.externalDevices) list.append(el(doc, "li", null, formatInline(device.value)));
    slot.append(list);
  }

  slot.append(heading(doc, "h3", "Co-simulation models"));
  if (circuit.cosim.length === 0) {
    slot.append(el(doc, "p", "empty", "No cosim_models entries."));
  }
  for (const model of circuit.cosim) {
    const section = el(doc, "div", "cosim-model");
    const title = el(doc, "h4", null, `model ${model.id}`);
    section.append(title);
    section.append(
      kvList(doc, [
        ["adapter", model.adapter],
        ["step", model.stepNs === null ? "—" : `${model.stepNs} ns`],
        ["vdd", model.vdd],
        ["inputs", formatInline(model.inputs)],
        ["outputs", formatInline(model.outputs)],
        ["probes", formatInline(model.probes)],
        ["sources", formatInline(model.sources)],
      ]),
    );
    if (model.netlistText !== null) {
      section.append(el(doc, "pre", "netlist", model.netlistText));
    }
    section.append(heading(doc, "h5", "Components"));
    if (model.components.length === 0) {
      section.append(el(doc, "p", "empty", "No components parsed from netlist_text."));
    } else {
      section.append(
        table(
          doc,
          ["name", "type", "nodes", "value", "line"],
          model.components.map((comp) => [comp.name, comp.kind, comp.nodes.join(" – "), comp.value, comp.line]),
        ),
      );
    }
    section.append(heading(doc, "h5", "Nets"));
    if (model.nets.length === 0) {
      section.append(el(doc, "p", "empty", "No nets parsed from netlist_text."));
    } else {
      section.append(
        table(
          doc,
          ["net", "connections"],
          model.nets.map((net) => [net.name, net.connections.map((c) => `${c.component}.${c.pin}`).join(", ")]),
        ),
      );
    }
    if (model.directives.length > 0) {
      section.append(heading(doc, "h5", "Directives"));
      const list = el(doc, "ul", "plain-list");
      for (const directive of model.directives) {
        list.append(el(doc, "li", null, `line ${directive.line}: ${directive.text}`));
      }
      section.append(list);
    }
    slot.append(section);
  }
}

// ---------------------------------------------------------------------------
// Simulation panel
// ---------------------------------------------------------------------------

function channelChart(doc, channel, tMinNs, tMaxNs) {
  const width = 320;
  const height = 96;
  const pad = 6;
  const points = downsample(channel.points, 400);
  const span = tMaxNs - tMinNs;
  const range = channel.max - channel.min;
  const coords = points.map(([t, v]) => {
    const x = pad + (span > 0 ? ((t - tMinNs) / span) * (width - 2 * pad) : 0);
    const y = range > 0 ? pad + (1 - (v - channel.min) / range) * (height - 2 * pad) : height / 2;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const svg = svgEl(doc, "svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "trace-chart",
    role: "img",
    "aria-label": `${channel.name} versus ${formatTimeNs(tMinNs)} to ${formatTimeNs(tMaxNs)}`,
  });
  const title = svgEl(doc, "title", {});
  title.textContent = `${channel.name}: ${channel.points.length} samples`;
  svg.append(title);
  svg.append(
    svgEl(doc, "polyline", {
      points: coords.join(" "),
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.25",
    }),
  );
  return svg;
}

function renderSimulation(slot, panel, simulation, doc) {
  slot.replaceChildren();
  if (simulation === null) {
    if (panel) panel.hidden = true;
    return;
  }
  if (panel) panel.hidden = false;

  slot.append(heading(doc, "h3", "Run"));
  slot.append(
    kvList(doc, [
      ["run_id", simulation.run.runId],
      ["status", simulation.run.status],
      ["stop_reason", simulation.run.stopReason],
      ["system", simulation.run.system],
      ["firmware", simulation.run.firmware],
      ["seq", simulation.run.seq],
      ["runs in session", simulation.runCount],
    ]),
  );

  slot.append(heading(doc, "h3", "Trace"));
  const trace = simulation.trace;
  if (!trace) {
    slot.append(el(doc, "p", "empty", `No trace record for run ${simulation.run.runId}.`));
  } else {
    slot.append(
      el(
        doc,
        "p",
        "muted",
        `${trace.sampleCount} samples, ${formatTimeNs(trace.tMinNs)} – ${formatTimeNs(trace.tMaxNs)}, columns: ${trace.columns.join(", ")}`,
      ),
    );
    if (trace.channels.length === 0) {
      slot.append(el(doc, "p", "empty", "No channel columns in this trace."));
    }
    for (const channel of trace.channels) {
      const figure = el(doc, "figure", "trace-figure");
      if (channel.points.length > 0) {
        figure.append(channelChart(doc, channel, trace.tMinNs, trace.tMaxNs));
      }
      const caption = el(
        doc,
        "figcaption",
        null,
        `${channel.name}: min ${formatNumber(channel.min)}, max ${formatNumber(channel.max)}, last ${formatNumber(channel.last)}`,
      );
      figure.append(caption);
      slot.append(figure);
    }
  }

  slot.append(heading(doc, "h3", "Fidelity gaps"));
  if (!simulation.fidelity) {
    slot.append(el(doc, "p", "empty", `No fidelity record for run ${simulation.run.runId}.`));
  } else if (simulation.fidelity.gaps.length === 0) {
    slot.append(el(doc, "p", "empty", "No fidelity gaps reported for this run."));
  } else {
    slot.append(
      table(
        doc,
        ["kind", "detail", "pc", "address"],
        simulation.fidelity.gaps.map((gap) => [gap.kind, gap.detail, formatHex(gap.pc), formatHex(gap.address)]),
      ),
    );
  }

  if (simulation.errors.length > 0) {
    slot.append(errorBlock(doc, simulation.errors.map((err) => `${err.source}: ${err.message}`)));
  }
}

/**
 * Render the three panels into the page slots under `root`.
 * `root` contains `[data-slot="terminal"|"circuit"|"simulation"]` containers
 * and the `[data-panel="simulation"]` section that stays hidden until a run.
 */
export function renderPanels(root, panels) {
  const doc = root.ownerDocument;
  const terminalSlot = root.querySelector('[data-slot="terminal"]');
  const circuitSlot = root.querySelector('[data-slot="circuit"]');
  const simulationSlot = root.querySelector('[data-slot="simulation"]');
  const simulationPanel = root.querySelector('[data-panel="simulation"]');

  if (terminalSlot) renderTerminal(terminalSlot, panels.terminal, panels.errors ?? [], doc);
  if (circuitSlot) renderCircuit(circuitSlot, panels.circuit, doc);
  if (simulationSlot) renderSimulation(simulationSlot, simulationPanel, panels.simulation, doc);
  return panels;
}
