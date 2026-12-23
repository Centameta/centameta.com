// Playground session replay: pure functions from one session.jsonl text state
// to the three read-only panels (terminal, circuit, simulation).
//
// Contract source: nixy-edge docs/playground.md §6.2 and docs/playground-session.md
// (schema_version "1.0"). No DOM, no Node builtins: the same module runs in the
// browser page (`/playground/`) and under `node --test`.
//
// Derivation rules:
//   terminal   = `terminal` records in `seq` order
//   circuit    = latest `file` record per board path: chip YAML (name/arch/core),
//                system manifest YAML (board_io, external_devices, cosim_models),
//                components/nets from cosim_models[].config.netlist_text
//   simulation = null until the first `run` record; then the latest run's
//                trace channels over simulated `time_ns` plus fidelity gaps
// Parse errors in YAML, SPICE, CSV, or JSON lines are returned as data so the
// page can render them as text instead of crashing.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "./contracts.mjs";

export const SESSION_SCHEMA_VERSION = "1.0";

export const RECORD_KINDS = Object.freeze(["terminal", "file", "run", "trace", "fidelity"]);

/** SPICE element letter -> human label (LabWired's in-core analog subset). */
export const SPICE_ELEMENT_KINDS = Object.freeze({
  R: "resistor",
  C: "capacitor",
  L: "inductor",
  V: "voltage_source",
  I: "current_source",
  D: "diode",
  Q: "transistor",
  M: "mosfet",
  J: "jfet",
  S: "switch",
  E: "vcvs",
  G: "vccs",
  F: "cccs",
  H: "ccvs",
});

// ---------------------------------------------------------------------------
// Session JSON Lines
// ---------------------------------------------------------------------------

/**
 * Parse one session.jsonl text into validated records plus per-line errors.
 * Invalid lines are reported in `errors` and skipped; they never throw.
 */
export function parseSession(text) {
  const records = [];
  const errors = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i].trim();
    if (raw === "") continue;
    let record;
    try {
      record = JSON.parse(raw);
    } catch (err) {
      errors.push({ line: lineNo, message: `invalid JSON: ${err.message}`, text: lines[i] });
      continue;
    }
    if (!isPlainObject(record)) {
      errors.push({ line: lineNo, message: "record is not a JSON object", text: lines[i] });
      continue;
    }
    if (record.schema_version !== SESSION_SCHEMA_VERSION) {
      errors.push({
        line: lineNo,
        message: `unsupported schema_version ${JSON.stringify(record.schema_version)}`,
        text: lines[i],
      });
      continue;
    }
    if (!RECORD_KINDS.includes(record.kind)) {
      errors.push({ line: lineNo, message: `unknown record kind ${JSON.stringify(record.kind)}`, text: lines[i] });
      continue;
    }
    if (!Number.isInteger(record.seq)) {
      errors.push({ line: lineNo, message: `record kind "${record.kind}" has no integer seq`, text: lines[i] });
      continue;
    }
    records.push(record);
  }
  // Monotonic `seq` is the schema rule; sorting keeps panel order correct even
  // if a recorder appended a line out of order.
  records.sort((a, b) => a.seq - b.seq);
  return { records, errors };
}

// ---------------------------------------------------------------------------
// YAML subset parser (indentation maps/sequences, scalars, flow collections,
// block scalars). Enough for LabWired chip YAML and system manifests; anything
// outside the subset raises a PlaygroundError with the offending line number.
// ---------------------------------------------------------------------------

function yamlError(message, line) {
  return new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `YAML parse error at line ${line}: ${message}`, {
    details: { line },
  });
}

function preprocessYaml(text) {
  const rawLines = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  return rawLines.map((raw, idx) => {
    const no = idx + 1;
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent += 1;
    const afterIndent = raw.slice(indent);
    if (afterIndent.startsWith("\t") && afterIndent.trim() !== "") {
      throw yamlError("tab indentation is not allowed", no);
    }
    const body = afterIndent.replace(/\s+$/, "");
    const blank = body === "";
    const comment = !blank && body.startsWith("#");
    return { no, raw, indent, text: body, blank, comment };
  });
}

function nextSignificant(lines, index) {
  let i = index;
  while (i < lines.length && (lines[i].blank || lines[i].comment)) i += 1;
  return i;
}

function isSeqLine(text) {
  return text === "-" || text.startsWith("- ");
}

function stripTrailingComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && i > 0 && /\s/.test(text[i - 1])) return text.slice(0, i);
  }
  return text;
}

function unescapeDouble(body, line) {
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) throw yamlError("dangling escape in double-quoted string", line);
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next === '"' || next === "\\" || next === "/") out += next;
    else out += next;
    i += 1;
  }
  return out;
}

function parseScalarText(raw, line) {
  const text = stripTrailingComment(raw).trim();
  if (text === "") return null;
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"')) throw yamlError("unterminated double-quoted string", line);
    return unescapeDouble(text.slice(1, -1), line);
  }
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) throw yamlError("unterminated single-quoted string", line);
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text === "true" || text === "True" || text === "TRUE") return true;
  if (text === "false" || text === "False" || text === "FALSE") return false;
  if (text === "null" || text === "~") return null;
  if (/^[-+]?0x[0-9a-fA-F_]+$/.test(text)) {
    const hex = Number(text.replace(/_/g, ""));
    if (Number.isFinite(hex)) return hex;
  }
  if (/^[-+]?[0-9][0-9_]*(\.[0-9_]+)?([eE][-+]?[0-9]+)?$/.test(text)) {
    const num = Number(text.replace(/_/g, ""));
    if (Number.isFinite(num)) return num;
  }
  return text;
}

function splitKeyValue(text, line) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i === text.length - 1 || text[i + 1] === " ")) {
      const rawKey = text.slice(0, i).trim();
      if (rawKey === "") throw yamlError("empty mapping key", line);
      const key = rawKey.startsWith('"') || rawKey.startsWith("'") ? String(parseScalarText(rawKey, line)) : rawKey;
      return [key, text.slice(i + 1).trim()];
    }
  }
  return null;
}

function looksLikeMappingEntry(text) {
  if (text.startsWith('"') || text.startsWith("'")) return false;
  if (text.startsWith("{") || text.startsWith("[")) return false;
  try {
    return splitKeyValue(text, 0) !== null;
  } catch {
    return true;
  }
}

/** Flow collection (`{a: b}`, `[1, 2]`) starting at `text[0]`. */
function parseFlow(text, line) {
  let pos = 0;
  const fail = (message) => yamlError(message, line);
  const skipWs = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  };
  function quoted() {
    const quote = text[pos];
    const start = pos;
    pos += 1;
    while (pos < text.length) {
      const ch = text[pos];
      if (quote === '"' && ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[pos + 1] === "'") {
          pos += 2;
          continue;
        }
        pos += 1;
        return parseScalarText(text.slice(start, pos), line);
      }
      pos += 1;
    }
    throw fail("unterminated quoted string in flow collection");
  }
  function sequence() {
    pos += 1; // [
    const out = [];
    skipWs();
    if (text[pos] === "]") {
      pos += 1;
      return out;
    }
    for (;;) {
      out.push(value());
      skipWs();
      if (text[pos] === ",") {
        pos += 1;
        skipWs();
        if (text[pos] === "]") {
          pos += 1;
          return out;
        }
        continue;
      }
      if (text[pos] === "]") {
        pos += 1;
        return out;
      }
      throw fail("expected \",\" or \"]\" in flow sequence");
    }
  }
  function mapping() {
    pos += 1; // {
    const out = {};
    skipWs();
    if (text[pos] === "}") {
      pos += 1;
      return out;
    }
    for (;;) {
      skipWs();
      let key;
      if (text[pos] === '"' || text[pos] === "'") {
        key = String(quoted());
      } else {
        const start = pos;
        while (pos < text.length && text[pos] !== ":" && text[pos] !== "}" && text[pos] !== ",") pos += 1;
        key = text.slice(start, pos).trim();
        if (key === "") throw fail("empty key in flow mapping");
      }
      skipWs();
      if (text[pos] !== ":") throw fail("expected \":\" in flow mapping");
      pos += 1;
      out[key] = value();
      skipWs();
      if (text[pos] === ",") {
        pos += 1;
        skipWs();
        if (text[pos] === "}") {
          pos += 1;
          return out;
        }
        continue;
      }
      if (text[pos] === "}") {
        pos += 1;
        return out;
      }
      throw fail("expected \",\" or \"}\" in flow mapping");
    }
  }
  function value() {
    skipWs();
    if (pos >= text.length) throw fail("unexpected end of flow collection");
    const ch = text[pos];
    if (ch === "{") return mapping();
    if (ch === "[") return sequence();
    if (ch === '"' || ch === "'") return quoted();
    const start = pos;
    while (pos < text.length && !",]}".includes(text[pos])) {
      if (text[pos] === ":" && (pos + 1 >= text.length || /[\s,\]}]/.test(text[pos + 1]))) break;
      pos += 1;
    }
    return parseScalarText(text.slice(start, pos), line);
  }
  const result = value();
  return [result, pos];
}

function parseBlockScalar(lines, lineIndex, parentIndent, indicator) {
  const style = indicator[0];
  const chomp = indicator.includes("-") ? "strip" : indicator.includes("+") ? "keep" : "clip";
  const collected = [];
  let contentIndent = null;
  let i = lineIndex + 1;
  for (; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.blank) {
      collected.push("");
      continue;
    }
    if (line.indent <= parentIndent) break;
    if (contentIndent === null) contentIndent = line.indent;
    const cut = Math.min(contentIndent, line.raw.length);
    collected.push(line.raw.slice(cut).replace(/\s+$/, ""));
  }
  while (collected.length > 0 && collected[collected.length - 1] === "") collected.pop();
  let body;
  if (style === ">") {
    const parts = [];
    for (const entry of collected) {
      if (entry === "") parts.push("\n");
      else if (parts.length > 0 && parts[parts.length - 1] !== "\n") parts.push(` ${entry}`);
      else parts.push(entry);
    }
    body = parts.join("");
  } else {
    body = collected.join("\n");
  }
  if (chomp === "strip") return [body, i];
  return [body === "" ? "" : `${body}\n`, i];
}

function parseValue(lines, lineIndex, indent, rest) {
  const line = lines[lineIndex];
  if (rest === "") {
    const k = nextSignificant(lines, lineIndex + 1);
    if (k < lines.length && lines[k].indent > indent) {
      return parseBlock(lines, k, lines[k].indent);
    }
    return [null, lineIndex + 1];
  }
  if (/^[|>][0-9]*[+-]?$/.test(rest)) {
    return parseBlockScalar(lines, lineIndex, indent, rest);
  }
  if (rest.startsWith("{") || rest.startsWith("[")) {
    const [value, end] = parseFlow(rest, line.no);
    if (end !== rest.length) {
      throw yamlError(`unexpected trailing content after flow collection: ${JSON.stringify(rest.slice(end))}`, line.no);
    }
    return [value, lineIndex + 1];
  }
  return [parseScalarText(rest, line.no), lineIndex + 1];
}

function parseMapping(lines, start, indent) {
  const map = {};
  let i = start;
  for (;;) {
    const j = nextSignificant(lines, i);
    if (j >= lines.length) return [map, j];
    const line = lines[j];
    if (line.indent < indent) return [map, j];
    if (line.indent > indent) throw yamlError("unexpected indentation", line.no);
    if (isSeqLine(line.text)) return [map, j];
    const pair = splitKeyValue(line.text, line.no);
    if (!pair) throw yamlError(`expected "key: value", found ${JSON.stringify(line.text)}`, line.no);
    const [key, rest] = pair;
    if (Object.prototype.hasOwnProperty.call(map, key)) throw yamlError(`duplicate key "${key}"`, line.no);
    const [value, next] = parseValue(lines, j, indent, rest);
    map[key] = value;
    i = next;
  }
}

function parseSequenceItemMapping(lines, startIndex, firstContent) {
  const line = lines[startIndex];
  const afterDash = line.raw.slice(line.indent + 1);
  const pad = afterDash.length - afterDash.trimStart().length;
  const itemIndent = line.indent + 1 + pad;
  const map = {};
  const first = splitKeyValue(firstContent, line.no);
  if (!first) throw yamlError(`expected "key: value", found ${JSON.stringify(firstContent)}`, line.no);
  const [key, rest] = first;
  const [value, next] = parseValue(lines, startIndex, itemIndent, rest);
  map[key] = value;
  let i = next;
  for (;;) {
    const j = nextSignificant(lines, i);
    if (j >= lines.length) return [map, j];
    const current = lines[j];
    if (current.indent < itemIndent) return [map, j];
    if (current.indent > itemIndent) throw yamlError("unexpected indentation in sequence item", current.no);
    if (isSeqLine(current.text)) return [map, j];
    const pair = splitKeyValue(current.text, current.no);
    if (!pair) throw yamlError(`expected "key: value", found ${JSON.stringify(current.text)}`, current.no);
    const [k2, r2] = pair;
    if (Object.prototype.hasOwnProperty.call(map, k2)) throw yamlError(`duplicate key "${k2}"`, current.no);
    const [v2, n2] = parseValue(lines, j, itemIndent, r2);
    map[k2] = v2;
    i = n2;
  }
}

function parseSequence(lines, start, indent) {
  const items = [];
  let i = start;
  for (;;) {
    const j = nextSignificant(lines, i);
    if (j >= lines.length) return [items, j];
    const line = lines[j];
    if (line.indent < indent) return [items, j];
    if (line.indent > indent) throw yamlError("unexpected indentation in sequence", line.no);
    if (!isSeqLine(line.text)) return [items, j];
    const content = line.text === "-" ? "" : line.text.slice(2).trim();
    if (content === "") {
      const k = nextSignificant(lines, j + 1);
      if (k < lines.length && lines[k].indent > indent) {
        const [value, next] = parseBlock(lines, k, lines[k].indent);
        items.push(value);
        i = next;
      } else {
        items.push(null);
        i = j + 1;
      }
      continue;
    }
    if (looksLikeMappingEntry(content)) {
      const [item, next] = parseSequenceItemMapping(lines, j, content);
      items.push(item);
      i = next;
      continue;
    }
    items.push(parseScalarText(content, line.no));
    i = j + 1;
  }
}

function parseBlock(lines, start, indent) {
  const line = lines[start];
  if (isSeqLine(line.text)) return parseSequence(lines, start, indent);
  return parseMapping(lines, start, indent);
}

/**
 * Parse the YAML subset used by LabWired chip YAML and system manifests.
 * Throws PlaygroundError(E_VALIDATION) with the line number on malformed input.
 */
export function parseYaml(text) {
  const lines = preprocessYaml(text);
  const first = nextSignificant(lines, 0);
  if (first >= lines.length) return {};
  if (lines[first].indent !== 0) throw yamlError("document must start at column 0", lines[first].no);
  const [value, next] = parseBlock(lines, first, 0);
  const rest = nextSignificant(lines, next);
  if (rest < lines.length) throw yamlError(`unexpected content: ${JSON.stringify(lines[rest].text)}`, lines[rest].no);
  return value;
}

// ---------------------------------------------------------------------------
// SPICE netlist subset (inline `netlist_text`)
// ---------------------------------------------------------------------------

/**
 * Parse the inline analog netlist into components and nets. Unknown lines and
 * malformed elements are collected in `errors` as text; never throws.
 */
export function parseSpiceNetlist(text) {
  const components = [];
  const directives = [];
  const errors = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const stripped = stripTrailingComment(lines[i]).replace(/;.*$/, "").trim();
    if (stripped === "" || stripped.startsWith("*")) continue;
    if (stripped.startsWith(".")) {
      directives.push({ line: lineNo, text: stripped });
      continue;
    }
    const tokens = stripped.split(/\s+/);
    const name = tokens[0];
    const letter = name[0].toUpperCase();
    const kind = SPICE_ELEMENT_KINDS[letter] ?? "unknown";
    if (tokens.length < 3) {
      errors.push({ line: lineNo, message: `SPICE line ${lineNo}: expected element name and two nodes, found ${JSON.stringify(stripped)}` });
      continue;
    }
    if (tokens.length < 4) {
      errors.push({ line: lineNo, message: `SPICE line ${lineNo}: element "${name}" is missing a value or model` });
      continue;
    }
    if (kind === "unknown") {
      errors.push({ line: lineNo, message: `SPICE line ${lineNo}: unsupported element type "${letter}" in ${JSON.stringify(name)}` });
    }
    components.push({
      name,
      kind,
      nodes: [tokens[1], tokens[2]],
      value: tokens.slice(3).join(" "),
      line: lineNo,
    });
  }
  const nets = [];
  const netIndex = new Map();
  for (const comp of components) {
    comp.nodes.forEach((node, pinIndex) => {
      let net = netIndex.get(node);
      if (!net) {
        net = { name: node, connections: [] };
        netIndex.set(node, net);
        nets.push(net);
      }
      net.connections.push({ component: comp.name, pin: pinIndex + 1 });
    });
  }
  return { components, nets, directives, errors };
}

// ---------------------------------------------------------------------------
// Panel derivation
// ---------------------------------------------------------------------------

function asText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function classifyBoardFile(parsed, path) {
  if (isPlainObject(parsed)) {
    if ("peripherals" in parsed || ("arch" in parsed && "core" in parsed)) return "chip";
    if ("chip" in parsed || "board_io" in parsed || "external_devices" in parsed || "cosim_models" in parsed) {
      return "system";
    }
  }
  const lower = String(path ?? "").toLowerCase();
  if (/chip/.test(lower)) return "chip";
  if (/system|board/.test(lower)) return "system";
  return "other";
}

function deriveCircuit(records) {
  const latest = new Map();
  for (const record of records) {
    if (record.kind === "file") latest.set(String(record.path ?? ""), record);
  }
  const files = [];
  const errors = [];
  const boardIo = [];
  const externalDevices = [];
  const cosim = [];
  const components = [];
  const nets = [];
  let mcu = null;
  let chipRef = null;

  for (const record of latest.values()) {
    const path = String(record.path ?? "");
    const content = String(record.content ?? "");
    let parsed = null;
    let parseError = null;
    try {
      parsed = parseYaml(content);
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
      errors.push({ path, source: "yaml", message: parseError });
    }
    const role = parseError ? classifyBoardFile(null, path) : classifyBoardFile(parsed, path);
    files.push({ path, seq: record.seq, role, parsed: parseError ? null : parsed, error: parseError, raw: parseError ? content : null });
    if (parseError) continue;

    if (role === "chip") {
      mcu = {
        name: asText(parsed.name),
        arch: asText(parsed.arch),
        core: asText(parsed.core),
        path,
        seq: record.seq,
      };
      continue;
    }
    if (role !== "system") continue;

    if (parsed.chip !== undefined && parsed.chip !== null) {
      chipRef = { path: asText(parsed.chip), seq: record.seq };
    }
    if (Array.isArray(parsed.board_io)) {
      for (const item of parsed.board_io) {
        if (!isPlainObject(item)) {
          boardIo.push({ id: asText(item), kind: null, peripheral: null, pin: null, signal: null, activeHigh: null, path });
          continue;
        }
        boardIo.push({
          id: asText(item.id),
          kind: asText(item.kind),
          peripheral: asText(item.peripheral),
          pin: typeof item.pin === "number" ? item.pin : asText(item.pin),
          signal: asText(item.signal),
          activeHigh: typeof item.active_high === "boolean" ? item.active_high : null,
          path,
        });
      }
    } else if (parsed.board_io !== undefined && parsed.board_io !== null) {
      errors.push({ path, source: "yaml", message: "board_io must be a list" });
    }

    if (Array.isArray(parsed.external_devices)) {
      for (const item of parsed.external_devices) externalDevices.push({ value: item, path });
    } else if (parsed.external_devices !== undefined && parsed.external_devices !== null) {
      errors.push({ path, source: "yaml", message: "external_devices must be a list" });
    }

    if (Array.isArray(parsed.cosim_models)) {
      parsed.cosim_models.forEach((item, modelIndex) => {
        const modelId = isPlainObject(item) ? asText(item.id) ?? `cosim-${modelIndex}` : `cosim-${modelIndex}`;
        if (!isPlainObject(item)) {
          errors.push({ path, source: "yaml", message: `cosim_models[${modelIndex}] is not a mapping` });
          return;
        }
        const config = isPlainObject(item.config) ? item.config : null;
        const netlistText = config && typeof config.netlist_text === "string" ? config.netlist_text : null;
        let spice = { components: [], nets: [], directives: [], errors: [] };
        if (netlistText === null) {
          errors.push({ path, source: "spice", message: `cosim model "${modelId}" has no config.netlist_text` });
        } else {
          spice = parseSpiceNetlist(netlistText);
          for (const err of spice.errors) {
            errors.push({ path, source: "spice", message: `cosim model "${modelId}": ${err.message}` });
          }
        }
        const model = {
          id: modelId,
          adapter: asText(item.adapter),
          stepNs: typeof item.step_ns === "number" ? item.step_ns : null,
          inputs: item.inputs ?? null,
          outputs: item.outputs ?? null,
          probes: config ? config.probes ?? null : null,
          sources: config ? config.sources ?? null : null,
          vdd: config ? config.vdd ?? null : null,
          netlistText,
          components: spice.components,
          nets: spice.nets,
          directives: spice.directives,
          path,
        };
        cosim.push(model);
        for (const comp of spice.components) components.push({ ...comp, model: modelId });
        for (const net of spice.nets) {
          nets.push({ model: modelId, name: net.name, connections: net.connections });
        }
      });
    } else if (parsed.cosim_models !== undefined && parsed.cosim_models !== null) {
      errors.push({ path, source: "yaml", message: "cosim_models must be a list" });
    }
  }

  if (chipRef && !mcu) {
    errors.push({
      path: chipRef.path ?? "",
      source: "session",
      message: `system manifest references chip file ${JSON.stringify(chipRef.path)} which is not in this session`,
    });
  }

  return {
    files,
    mcu,
    chipRef,
    boardIo,
    externalDevices,
    cosim,
    components,
    nets,
    errors,
  };
}

function deriveTrace(record, errors) {
  const columns = Array.isArray(record.columns) ? record.columns.map(String) : [];
  const format = asText(record.format);
  const base = {
    seq: record.seq,
    format,
    columns,
    timeColumn: columns[0] ?? null,
    channels: [],
    sampleCount: 0,
    skippedRows: 0,
    tMinNs: null,
    tMaxNs: null,
  };
  if (format !== "csv") {
    errors.push({ source: "trace", message: `trace record seq ${record.seq}: unsupported format ${JSON.stringify(format)}` });
    return base;
  }
  if (columns.length < 2) {
    errors.push({ source: "trace", message: `trace record seq ${record.seq}: expected a time column and at least one channel` });
    return base;
  }
  const channels = columns.slice(1).map((name) => ({ name, points: [], min: Infinity, max: -Infinity, last: null }));
  let tMin = Infinity;
  let tMax = -Infinity;
  let samples = 0;
  let skipped = 0;
  const lines = String(record.data ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (raw === "") continue;
    const cells = raw.split(",").map((cell) => cell.trim());
    if (cells.length !== columns.length) {
      skipped += 1;
      if (skipped <= 5) {
        errors.push({
          source: "trace",
          message: `trace row ${i + 1}: expected ${columns.length} values, found ${cells.length}`,
        });
      }
      continue;
    }
    const t = Number(cells[0]);
    if (!Number.isFinite(t)) {
      skipped += 1;
      if (skipped <= 5) {
        errors.push({ source: "trace", message: `trace row ${i + 1}: non-numeric ${columns[0]} ${JSON.stringify(cells[0])}` });
      }
      continue;
    }
    const values = [];
    let rowOk = true;
    for (let c = 1; c < columns.length; c += 1) {
      const v = Number(cells[c]);
      if (!Number.isFinite(v)) {
        rowOk = false;
        if (skipped <= 5) {
          errors.push({ source: "trace", message: `trace row ${i + 1}: non-numeric ${columns[c]} ${JSON.stringify(cells[c])}` });
        }
        break;
      }
      values.push(v);
    }
    if (!rowOk) {
      skipped += 1;
      continue;
    }
    samples += 1;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
    values.forEach((v, idx) => {
      const channel = channels[idx];
      channel.points.push([t, v]);
      if (v < channel.min) channel.min = v;
      if (v > channel.max) channel.max = v;
      channel.last = v;
    });
  }
  if (skipped > 5) {
    errors.push({ source: "trace", message: `trace record seq ${record.seq}: ${skipped - 5} further malformed rows skipped` });
  }
  return {
    ...base,
    channels: channels.map((channel) => ({
      ...channel,
      min: channel.points.length > 0 ? channel.min : null,
      max: channel.points.length > 0 ? channel.max : null,
    })),
    sampleCount: samples,
    skippedRows: skipped,
    tMinNs: samples > 0 ? tMin : null,
    tMaxNs: samples > 0 ? tMax : null,
  };
}

function deriveSimulation(records) {
  const runs = records.filter((record) => record.kind === "run");
  if (runs.length === 0) return null;
  const firstRun = runs[0];
  const run = runs[runs.length - 1];
  const runId = asText(run.run_id) ?? "";
  const errors = [];
  const traceRecord = [...records].reverse().find((record) => record.kind === "trace" && asText(record.run_id) === runId) ?? null;
  const fidelityRecord =
    [...records].reverse().find((record) => record.kind === "fidelity" && asText(record.run_id) === runId) ?? null;

  const trace = traceRecord ? deriveTrace(traceRecord, errors) : null;

  let fidelity = null;
  if (fidelityRecord) {
    const gaps = Array.isArray(fidelityRecord.gaps) ? fidelityRecord.gaps : [];
    if (!Array.isArray(fidelityRecord.gaps)) {
      errors.push({ source: "fidelity", message: `fidelity record seq ${fidelityRecord.seq}: gaps must be a list` });
    }
    fidelity = {
      seq: fidelityRecord.seq,
      gaps: gaps.map((gap) =>
        isPlainObject(gap)
          ? {
              kind: asText(gap.kind),
              detail: asText(gap.detail),
              pc: typeof gap.pc === "number" ? gap.pc : null,
              address: typeof gap.address === "number" ? gap.address : null,
            }
          : { kind: null, detail: asText(gap), pc: null, address: null },
      ),
    };
  }

  return {
    openedBySeq: firstRun.seq,
    runCount: runs.length,
    run: {
      seq: run.seq,
      runId,
      system: asText(run.system),
      firmware: asText(run.firmware),
      status: asText(run.status),
      stopReason: asText(run.stop_reason),
    },
    trace,
    fidelity,
    errors,
  };
}

/**
 * Derive all three panels from parsed session records. Pure: same records in,
 * same panels out; nothing is stored outside the returned object.
 */
export function derivePanels(records, { sessionErrors = [] } = {}) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    terminal: ordered
      .filter((record) => record.kind === "terminal")
      .map((record) => ({ seq: record.seq, text: String(record.text ?? "") })),
    circuit: deriveCircuit(ordered),
    simulation: deriveSimulation(ordered),
    errors: [...sessionErrors],
  };
}

/**
 * Thin the polyline used for the trace chart while keeping the first and last
 * samples. Pure and deterministic.
 */
export function downsample(points, maxPoints = 400) {
  if (!Array.isArray(points) || points.length <= maxPoints || maxPoints < 2) return points;
  const step = (points.length - 1) / (maxPoints - 1);
  const out = [];
  for (let i = 0; i < maxPoints; i += 1) out.push(points[Math.round(i * step)]);
  return out;
}
