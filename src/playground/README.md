# Playground Scaffold (`src/playground/`)

Executable, dependency-free reference contract for the six-pane playground
architecture defined in [`docs/PLAYGROUND_ARCHITECTURE.md`](../../docs/PLAYGROUND_ARCHITECTURE.md).
Every module is plain ESM with no Node builtins and no npm dependencies, so the
same files run in the browser and under `node --test`.

The scaffold is **not** wired into the static site routes yet: `index.html`,
`agent/`, `dev/`, and `blogs/` are untouched. A later phase adds a `/playground/`
page that imports these modules plus the real `labwired-wasm` engine and build
worker assets.

## Module map

| Path | Role |
| --- | --- |
| `contracts.mjs` | Schema versions, pane ids, error taxonomy, Circuit Netlist 1.0 validation / ERC / canonicalization, LabWired manifest projection |
| `events.mjs` | Envelope validation, typed bus, request/response correlation, stream frames |
| `store.mjs` | Single-owner slices, transactions, revisions, subscriptions, snapshots |
| `layout.mjs` | Desktop / medium / narrow layout contracts and validation |
| `hash.mjs` | Synchronous SHA-256 for canonical netlist hashes, cache keys, artifacts |
| `panes/circuit.mjs` | Netlist ownership, ERC, selection, undo/redo, manifest export |
| `panes/simulation.mjs` | Engine lifecycle (`idle/ready/running/paused/failed`), clock, trace/serial streams |
| `panes/code-editor.mjs` | Virtual file tree, CAS saves, diagnostics, build cache, artifact handoff |
| `panes/edge-device.mjs` | Virtual inputs from netlist switches, serial/MQTT hooks, desired/applied config, OTA inspection, log ring |
| `panes/server.mjs` | Simulated broker + fleet-server HTTP mock (`/readings`, `/config`), dedupe, payload inspector |
| `panes/dashboard.mjs` | Widget model, bindings/transforms, freshness, allowlisted commands with requested/confirmed state |
| `adapters/labwired.mjs` | Engine adapter contract assertions + deterministic mock engine |
| `adapters/nixy-edge.mjs` | Wire-protocol JSON projection, endpoint validation (secret rejection), MQTT topic map |
| `index.mjs` | `createPlayground()` wiring shell slices, bus, and all six panes |
| `fixtures/*.json` | Canonical RC oscilloscope and capacitive-touch netlists |
| `playground.test.mjs` | Node contract tests (no external dependencies) |

## Test command

```sh
node --test src/playground/playground.test.mjs
```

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
authoritative for the Rust side of the netlist schema.
