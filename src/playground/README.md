# Playground Scaffold (`src/playground/`)

Executable, dependency-free reference contract for the six-pane playground
architecture defined in [`docs/PLAYGROUND_ARCHITECTURE.md`](../../docs/PLAYGROUND_ARCHITECTURE.md).
Every module is plain ESM with no Node builtins and no npm dependencies, so the
same files run in the browser and under `node --test`.

The scaffold is **not** wired into `index.html`, `agent/`, `dev/`, or `blogs/`.
The first read-only slice is wired at [`/playground/`](../../playground/index.html):
one static page that loads a `session.jsonl` fixture and renders the terminal,
circuit, and simulation panels through `session.mjs` and `session-render.mjs`.
The six-pane scaffold below stays the contract for later phases (editor,
edge-device, server, dashboard panes, and the real LabWired engine).

The simulation source of truth is **LabWired board text** (chip YAML + system
manifest YAML, including inline `cosim_models[].config.netlist_text`), owned by
LabWired. Circuit Netlist 1.0 in `contracts.mjs` is the JSON projection/export
contract of that board text, mirrored from `nixy-edge` `circuit-core`; it is
not a simulation input. The read-only page derives its circuit panel from the
board text in `session.jsonl` and does not use Circuit Netlist 1.0. The
editable-circuit session is board-text-driven: the Circuit pane emits chip YAML
+ system manifest YAML from the edited netlist with `toBoardText()` (§7.4), and
the Simulation pane and engine adapter take `board: {chipYaml, systemYaml}`.

## Module map

| Path | Role |
| --- | --- |
| `contracts.mjs` | Schema versions, pane ids, error taxonomy, Circuit Netlist 1.0 (JSON projection of the LabWired board text) validation / ERC / canonicalization |
| `board-text.mjs` | Board-text emitter (§7.4): `toBoardText(netlist, options) -> {chipYaml, systemYaml}`, `board_io`/route/SPICE-subset emission, `E_UNSUPPORTED_NETLIST` preconditions |
| `chips/stm32f401.json` | Pinned chip catalog entry: verbatim LabWired `configs/chips/stm32f401.yaml` text plus pad metadata (`name`, `cpu_hz`, `io_voltage_v`, `gpio_output_ohms`, `analog_pins`) |
| `events.mjs` | Envelope validation, typed bus, request/response correlation, stream frames |
| `store.mjs` | Single-owner slices, transactions, revisions, subscriptions, snapshots |
| `layout.mjs` | Desktop / medium / narrow layout contracts and validation |
| `hash.mjs` | Synchronous SHA-256 for canonical netlist hashes, cache keys, artifacts |
| `panes/circuit.mjs` | Netlist ownership, ERC, selection, undo/redo, `toBoardText(options)` board-text emission (§7.4) |
| `panes/simulation.mjs` | Engine lifecycle (`idle/ready/running/paused/failed`), clock, trace/serial streams; session input is `board: {chipYaml, systemYaml}` |
| `panes/code-editor.mjs` | Virtual file tree, CAS saves, diagnostics, build cache, artifact handoff |
| `panes/edge-device.mjs` | Virtual inputs from netlist switches, serial/MQTT hooks, desired/applied config, OTA inspection, log ring |
| `panes/server.mjs` | Simulated broker + fleet-server HTTP mock (`/readings`, `/config`), dedupe, payload inspector |
| `panes/dashboard.mjs` | Widget model, bindings/transforms, freshness, allowlisted commands with requested/confirmed state |
| `adapters/labwired.mjs` | Engine adapter contract assertions + deterministic mock engine reading `chipYaml`/`systemYaml` |
| `adapters/nixy-edge.mjs` | Wire-protocol JSON projection, endpoint validation (secret rejection), MQTT topic map |
| `index.mjs` | `createPlayground()` wiring shell slices, bus, and all six panes |
| `session.mjs` | `session.jsonl` parsing, YAML subset + SPICE netlist parsing, three-panel derivation |
| `session-render.mjs` | Read-only DOM rendering of the three panels (text nodes only, no listeners) |
| `fixtures/*.json` | Canonical RC oscilloscope and capacitive-touch netlists |
| `fixtures/rc-oscilloscope-lab.session.jsonl` | Vendored reference session (schema 1.0) loaded by `/playground/` |
| `playground.test.mjs` | Node contract tests (no external dependencies) |

## Test command

```sh
node --test src/playground/playground.test.mjs
```

## Read-only session replay page

[`/playground/`](../../playground/index.html) is a static page (no server, no
bundler) with three read-only panels — terminal transcript, circuit view, and
simulation — all pure functions of one `session.jsonl` file. It fetches
`fixtures/rc-oscilloscope-lab.session.jsonl` once and makes no further network
requests; replacing that file with another valid session changes all three
panels without code changes. The simulation panel stays hidden until the first
`run` record. No buttons, editable fields, or state-changing handlers.

## Runtime boundaries (summary)

- The **shell** owns `project` and `ui` slices and dispatches commands to panes.
- Each pane owns exactly one store slice; `store.transaction(owner, slice, fn)`
  rejects writes from any other pane.
- Cross-pane effects only happen through commands (`bus.request`) and facts are
  broadcast as events (`bus.publish`); high-rate data uses `kind: "stream"`
  frames with `cursor`/`dropped` counters.
- `simulation.trace` samples are keyed by **simulated** `time_ns`; the injected
  `now()` clock is only used for server freshness and diagnostics.
- The mock engine reports a `MOCK_ANALOG` fidelity gap so the UI never implies
  physical validation; swap in the real `labwired-wasm` adapter behind
  `assertEngineAdapter` without touching the panes.

## Contract change rule

`docs/PLAYGROUND_ARCHITECTURE.md` is the contract source. Any change to the
netlist schema, message catalog, or pane slice shape must update the blueprint
and this scaffold together, and `nixy-edge`'s `circuit-core` crate is
authoritative for the Rust side of the Circuit Netlist 1.0 JSON projection
(schema, canonical JSON, ERC — no solver, no LabWired adapter). LabWired board
text (chip YAML + system manifest YAML, including inline
`cosim_models[].config.netlist_text`) is the simulation source of truth; the
netlist is a lossy JSON projection of it and is not a simulation input.
