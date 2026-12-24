# Playground Multi-Pane Architecture

> **Superseded (2026-12-23):** This legacy 6-pane JS architecture is **superseded as the default path** by `Centameta/nixy-edge` decision `t_20261223_2x3_showcase` (`Hermes/reference/2026-12-23-centameta-2x3-browser-showcase-design.md`).
>
> - **Active v1 stack:** **LabWired-first** (`third_party/labwired/` at `0.26.0 @ 4b5288d`) + **Leptos + Rust + WASM** wired to `crates/wasm`.
> - **Active v1 layout:** Dynamic 7-pane window model opening on a **2×3 grid** (`terminal-1`, `circuit`, `simulation` on Row 1 for node; `terminal-2`, `edge-device`, `dashboard` on Row 2 for edge/cloud).
> - **Active v1 scope:** **Pure browser, strictly deterministic (no LLM, no backend servers, no API keys)**, with basic playback controls (`play`, `pause`, `reset`, `step`) emitting the same command strings as the terminals.
> - **Naming & route:** **`Live Preview`** or **`System Preview`** (route `/preview` or `/demo`), NOT "Playground" or "Prototype".
> - **Historical files:** The historical JS files in `src/playground/` are preserved for reference only—do not expand or delete them.

Status: **v1.0 architecture blueprint (locked contract)** · Scope: `centameta.com` browser playground
Companion scaffold: [`src/playground/`](../src/playground/README.md) · Last updated: 2026-12-23

This document defines the six-pane architecture for the Rust/WASM circuit simulation
playground on `centameta.com`. It specifies the layout grid, state synchronization
model, inter-pane message and event contracts, and runtime boundaries for the
**Circuit**, **Simulation**, **Code Editor**, **Edge Device**, **Server**, and
**Dashboard** panes, and aligns the browser contracts with `labwired` (simulation
engine) and `nixy-edge` (edge/fleet contracts).

The blueprint is intentionally implementation-neutral about UI frameworks. The
accompanying `src/playground/` modules are the executable, dependency-free
reference contract used by tests and by later implementation tasks.

---

## 1. Scope, goals, and constraints

### 1.1 Goals

- One deterministic browser workspace where a user can draw/serialize a circuit,
  run unmodified firmware on an emulated MCU against that circuit, compile or load
  firmware artifacts, expose the MCU as a virtual edge device, connect it to a
  simulated MQTT/HTTP backend, and observe/control the system from a live dashboard.
- Keep simulation, firmware compilation, device I/O, and network semantics behind
  explicit, versioned contracts so each pane can be implemented and tested
  independently.
- Reuse `labwired`'s WASM engine (`labwired-wasm`) and `nixy-edge`'s versioned
  contracts (`wire-protocol`, fleet-server HTTP routes, circuit netlist schema)
  without modifying either repository from this repo.
- Run entirely in the browser by default with no account, no backend, and no live
  credentials; external endpoints are opt-in and explicit.

### 1.2 Non-goals for v1.0

- No production deployment, no live cloud broker credentials, no multi-user
  collaboration, no durable cloud storage.
- No analog device physics beyond what `labwired` models; no claim of hardware
  validation.
- No browser-side Rust/C compiler implementation in this task. The Code Editor
  defines the build-worker interface and artifact handoff; the toolchain is a
  follow-up implementation.
- No changes to source code in `labwired` or `nixy-edge`. Cross-repo integration
  is adapter-only in `centameta.com`.

### 1.3 Cross-repo contract sources

| Contract | Canonical owner | What the playground consumes | Playground rule |
| --- | --- | --- | --- |
| LabWired board text (simulation source of truth) | `labwired` (`third_party/labwired`: chip YAML + system manifest YAML, including inline `cosim_models[].config.netlist_text` SPICE subset) | Chip config, `board_io`, co-simulation models, probes, inline analog netlist text — the engine's simulation input | Read by the engine directly; in the editable-circuit phase the Circuit pane emits board text from the edited netlist (§7.4); Circuit Netlist 1.0 is a lossy JSON projection of it (§7.3) |
| WASM engine ABI | `labwired` (`crates/wasm`: `WasmSimulator`, `WasmWorld`, `WasmFlexRuntime`) | Firmware loading, deterministic stepping, analog traces, inputs, snapshots, UART/console, MQTT fabric inspection | Wrap behind `LabwiredEngineAdapter`; never import engine internals or call `Cpu::step` directly |
| Circuit netlist schema 1.0 | `nixy-edge` `circuit-core` crate (contract defined in §7 here) — the **JSON projection** of the board text | Versioned JSON netlist, ERC diagnostics, canonical serialization | `src/playground/contracts.mjs` mirrors validation for UI. `circuit-core` owns only the Circuit Netlist 1.0 JSON contract (schema, canonical JSON, ERC) — no solver, no board-text parser, no WASM facade, and no implemented LabWired adapter |
| Wire protocol | `nixy-edge` `crates/wire-protocol` (Postcard, version byte, `Message` v1/v2) | `Telemetry`, `DesiredConfig`, `AppliedConfig`, `Ack`; `NodeId`/`RecordId` are 16 bytes | UI uses JSON projection only at the display boundary; transport frames stay versioned binary |
| Fleet HTTP API | `nixy-edge` `apps/fleet-server` | `GET /readings` (`x-telemetry-status`, `cache-control: no-store`), `GET/POST /config` | Simulated Server pane mirrors status/dedupe/desired-vs-applied semantics |
| Zenoh/MQTT topic map | `nixy-edge` bench + this doc (§11.4) | Telemetry/config keys and topic projection | Topic names are versioned; renames require a schema version bump |

The simulation source of truth is **LabWired board text**: chip YAML plus
system manifest YAML, including the inline `cosim_models[].config.netlist_text`
SPICE subset, owned by LabWired (`third_party/labwired`). Circuit Netlist 1.0
(§7.3) is the JSON projection/export contract of that board text, owned by
`nixy-edge` `circuit-core`; it is not a simulation input and not a second
source of truth. `nixy-edge`'s `sim-core` (solver) and `playground-wasm`
(JSON/WASM facade) crates were retired and deleted; `circuit-core` contains no
solver and no LabWired adapter (§7.4). The shipped read-only three-panel
prototype derives its circuit view from the board text in `session.jsonl` and
does not use Circuit Netlist 1.0. In the editable-circuit phase the engine
session stays board-text-driven: the Circuit pane emits the two YAML texts from
the edited netlist (§7.4) and the Simulation pane hands them to
`WasmSimulator::new_from_config`; the netlist is never a session input.

Pinned engine facts the adapter may rely on (from the `labwired` checkout):
`WasmSimulator::new` / `new_from_config`, `step_batch`, `step_single`,
`drain_uart_output`, `set_input` / `set_inputs` / `list_inputs`,
`analog_channels`, `analog_trace_snapshot`, `analog_series`,
`mqtt_fabric_*`, `snapshot_save` / `snapshot_restore`; `WasmWorld` for multi-node
environments; `WasmFlexRuntime` for Flex scripts. The engine has no UI code and
no filesystem access in WASM.

---

## 2. Terminology and invariants

- **Pane**: one of six independently owned UI/runtime modules (`circuit`,
  `simulation`, `code-editor`, `edge-device`, `server`, `dashboard`).
- **Slice**: a named, single-owner region of the shared store (§5.1).
- **Command**: an intent sent to the pane that owns the target slice. It may be
  accepted, rejected, or fail; only the owner mutates its slice.
- **Event**: an immutable fact emitted after a state change, broadcast to
  subscribers.
- **Stream frame**: a high-rate telemetry/waveform batch that bypasses the
  command bus and is delivered with a sequence number and cursor.
- **Project document**: the persisted, versioned bundle of netlist, firmware
  files, non-secret endpoint configuration, and dashboard widget layout.
- **Simulated time (`time_ns`)**: the engine's deterministic time base in
  integer nanoseconds (safe integer in JS; `u64` in Rust). **Host time** is
  wall-clock metadata used only for scheduling/diagnostics.

### 2.1 Invariants

1. **Determinism**: the same project document, firmware artifact, input sequence,
   and command journal produce byte-identical traces and telemetry. Wall clock,
   `Math.random()`, and thread timing never affect engine, edge, or server state.
2. **Single writer**: every state slice has exactly one owning pane. Panes read
   other slices through selectors and send commands/events; they never mutate
   another pane's slice directly.
3. **Engine purity**: the simulation engine contains no DOM, UI, storage, or
   network code. All interaction is commands/results and data outputs.
4. **Unmodified firmware**: firmware artifacts are executed as compiled; no
   simulator hooks, source rewrites, or special entry points are required.
5. **Versioned boundaries**: every persisted document, worker message, event
   envelope, wire frame, and netlist carries `schema_version`.
6. **Bounded memory**: every log, message, trace, and payload buffer has an
   explicit cap and drop counter; drops are reported, never silent.
7. **No secrets in project state**: credentials are referenced by opaque
   `authRef` names resolved at runtime; passwords/tokens are rejected from
   endpoint config and never logged.
8. **Honest status**: desired configuration is never displayed as applied until
   the target confirms (`AppliedConfig`); stale telemetry is labeled stale, not
   extrapolated.

---

## 3. System context and runtime boundaries

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Main thread — Playground shell (DOM, layout, focus, accessibility)           │
│  Circuit │ Simulation │ Code Editor │ Edge Device │ Server │ Dashboard       │
│  Shared store (slices, selectors) + typed event bus                          │
└───────────────▲───────────────────────────────────────────┬──────────────────┘
                │ versioned messages (structured clone)     │
        ┌───────┴───────────────────────────────────────────▼───────┐
        │ Core runtime worker (single deterministic scheduler)      │
        │  • Simulation owner: labwired-wasm session + clock        │
        │  • Virtual edge device: peripherals, serial/MQTT hooks    │
        │  • Simulated server: in-memory MQTT broker + HTTP routes  │
        │  • Trace ring buffers, snapshot journal, input queue      │
        └───────────────▲───────────────────────────────────────────┘
                        │ build request / artifact + diagnostics
        ┌───────────────┴───────────────────────────────────────────┐
        │ Build worker (pinned compiler WASM toolchain, no network) │
        └───────────────────────────────────────────────────────────┘
```

### 3.1 Boundary responsibilities

| Boundary | Owns | Must not |
| --- | --- | --- |
| Shell / main thread | DOM rendering, layout, focus, pane controllers, store, user input, persistence UI | Step the CPU, simulate brokers, compile firmware, or hold engine state as the source of truth |
| Core runtime worker | WASM engine session, deterministic event scheduler, simulation clock, virtual edge device, simulated MQTT broker/HTTP backend, trace buffers | Touch DOM, read host filesystem, make unapproved network calls |
| Build worker | Compiling source files into a firmware artifact, diagnostics, artifact hashing | Modify the running simulation, hold credentials, access the network by default |
| Storage | Persisted project documents and non-secret preferences | Persist secrets, telemetry streams, or raw credentials |
| External network (opt-in) | A user-approved external MQTT/HTTP endpoint | Be enabled by default or receive credentials from project state |

### 3.2 Why a single core worker

The simulation clock, virtual device, broker, and dashboard telemetry must share
one causal order. Running them in one worker with a deterministic scheduler
avoids cross-worker clock races and makes replay exact. The UI can stay responsive
because the worker accepts bounded work budgets and returns batches; a slow
engine cannot block paint or input.

- **No SharedArrayBuffer requirement**: default transport is structured clone
  with transferable `ArrayBuffer`s for trace batches. A future zero-copy path is
  an optimization, not a contract requirement; the page must not require
  COOP/COEP headers for v1.
- **Crash isolation**: if the core worker fails, the shell shows a recoverable
  error, preserves the project document, and can respawn the worker and restore
  the last accepted snapshot. If the build worker fails, the running simulation
  is untouched.
- **Scheduling**: the worker processes one message at a time in FIFO order,
  tags every emitted event with a monotonic `seq`, and never interleaves two
  engine budgets. `run` budgets are capped per frame (§8.5).

### 3.3 Worker message envelope

All shell↔worker messages use the same envelope as the pane bus (§6.1), with
`kind: "command" | "event" | "stream" | "response"` and an explicit
`schema_version`. Worker requests carry `correlation_id` and an optional
`idempotency_key`; worker responses carry the same `correlation_id` and either
`payload` or `error`. A command that mutates engine state must be idempotent for
a repeated `idempotency_key` within a session.

---

## 4. Layout grid

### 4.1 Desktop (`>= 1280px`)

A 12-column, 3-row workbench grid with a persistent top command bar and a thin
status bar. Named areas keep all six panes visible at once:

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Top bar: project · save state · run/pause/step/reset · sim time · badges      │
├──────────────────────────────────────┬───────────────────────────────────────┤
│                                      │  Code Editor                          │
│  Circuit                             │  (firmware tree + editor)             │
│  (schematic canvas)                  ├───────────────────┬───────────────────┤
│                                      │  Edge Device      │  Server           │
│                                      │  (virtual MCU/IO) │  (broker/HTTP)    │
├──────────────────────────────────────┴───────────────────┴───────────────────┤
│  Simulation (controls + waveforms)      │  Dashboard (widgets + commands)     │
├──────────────────────────────────────────────────────────────────────────────┤
│ Status bar: engine fidelity · artifact hash · edge/server link · errors       │
└──────────────────────────────────────────────────────────────────────────────┘
```

CSS grid areas (12 columns × 3 rows):

```css
grid-template-areas:
  "circuit circuit circuit circuit circuit circuit code code code code code code"
  "circuit circuit circuit circuit circuit circuit edge edge edge server server server"
  "simulation simulation simulation simulation simulation simulation simulation dashboard dashboard dashboard dashboard dashboard";
grid-template-columns: repeat(12, minmax(0, 1fr));
grid-template-rows: minmax(17rem, 1.15fr) minmax(12rem, 0.85fr) minmax(15rem, 1fr);
```

| Pane | Area | Default span | Min size | Primary purpose |
| --- | --- | --- | --- | --- |
| Circuit | `circuit` | 6 cols × 2 rows | 36rem × 24rem | Schematic canvas, palette, wiring, ERC, netlist JSON |
| Simulation | `simulation` | 7 cols × 1 row | 32rem × 14rem | Run/pause/step/reset, clock, waveform/probe view, serial |
| Code Editor | `code-editor` | 6 cols × 1 row | 28rem × 12rem | File tree, C/Rust editor, diagnostics, build/load artifact |
| Edge Device | `edge-device` | 3 cols × 1 row | 18rem × 12rem | Virtual peripherals, serial/MQTT hooks, config/OTA, logs |
| Server | `server` | 3 cols × 1 row | 18rem × 12rem | Simulated broker/HTTP endpoints, connection status, payload inspector |
| Dashboard | `dashboard` | 5 cols × 1 row | 22rem × 14rem | Gauges/charts driven by streams, command triggers |

### 4.2 Medium (`768px–1279px`)

Six columns, four rows; all six panes remain visible and scroll vertically:

```css
grid-template-areas:
  "circuit circuit circuit circuit circuit circuit"
  "code code code edge edge edge"
  "server server server server server server"
  "simulation simulation simulation dashboard dashboard dashboard";
```

### 4.3 Narrow (`< 768px`)

A single-column tabbed workspace. A tab bar lists all six panes in the fixed
order `Circuit`, `Simulation`, `Code Editor`, `Edge Device`, `Server`,
`Dashboard`. Panes stay mounted with `hidden` so selection, buffers, and trace
cursors survive switching. The active pane is reflected in the URL hash
(`#pane=simulation`) and the last active pane is restored on reload. Focus moves
to the active pane heading on tab change; tabs use `role="tablist"` /
`role="tab"` / `role="tabpanel"` with arrow-key navigation.

### 4.4 Layout behavior

- **Collapse**: each pane header can collapse its body to the header. Collapsed
  panes keep their state and show a status badge (e.g., `running`, `3 errors`,
  `stale`). The shell recomputes spans so no pane is permanently hidden; the
  layout state is stored in the `ui` slice and persisted as a preference.
- **Resize**: desktop row/column splitters adjust adjacent tracks within min
  sizes. Sizes persist as fractions and are clamped on viewport change.
- **Order**: DOM order follows a logical flow for keyboard/screen-reader users:
  Circuit → Code Editor → Edge Device → Server → Simulation → Dashboard (visual
  placement is CSS-only).
- **Top bar**: project name, dirty/saved indicator, simulation transport controls
  (Run/Pause/Step/Reset), simulated time readout, build/artifact badge, edge and
  server connection badges, and a layout reset action. Transport controls are
  mirrored in the Simulation pane; both dispatch the same commands.
- **Status bar**: engine/fidelity status, active artifact hash (short), active
  transport endpoints, error count, and a diagnostics export action.

---

## 5. State management and synchronization

### 5.1 Store slices and ownership

The shell owns one store. Each slice is JSON-serializable (or holds typed-array
references in a dedicated non-persisted cache), has a single owning pane, and
carries a monotonically increasing `revision` for change detection.

| Slice | Owner | Contents | Persisted |
| --- | --- | --- | --- |
| `project` | shell | `projectId`, `name`, `schemaVersion`, `dirty`, `lastSavedAt` | Yes (metadata) |
| `ui` | shell | active pane, pane sizes, collapsed panes, theme, inspector state | Yes (preferences) |
| `circuit` | Circuit | Circuit Netlist 1.0 JSON projection (editable-circuit phase; the prototype derives the circuit view from LabWired board text), the board text emitted from it (§7.4), selection, viewport, ERC diagnostics, netlist revision | Yes (netlist) |
| `simulation` | Simulation | lifecycle status, `timeNs`, `cycles`, `clockHz`, active artifact metadata, probe channels, trace cursors, fidelity gaps, last error | No (runtime); artifact ref yes |
| `editor` | Code Editor | virtual file tree, open file, dirty buffers, diagnostics, build status, last artifact metadata | Yes (sources + non-secret config) |
| `edge` | Edge Device | device identity, virtual peripheral inputs, serial/MQTT link state, desired/applied config, OTA state, logs | Device config yes; logs no |
| `server` | Server | endpoint definitions (non-secret), connection states, subscriptions, bounded message/payload log, HTTP mock state | Endpoints yes; logs no |
| `dashboard` | Dashboard | widget definitions, bindings, layout, pending commands, last command results | Yes (widgets/layout) |

Persisted state is assembled into the **project document** (§5.5). Runtime
slices (`simulation`, logs, message buffers, trace samples) are reconstructed on
load and never written to storage.

### 5.2 Update flow

```text
user gesture / worker event
        │
        ▼
pane controller validates local intent
        │  dispatch command (owner-addressed)
        ▼
event bus → owning pane handler
        │  validate against contract + current state
        ▼
store.transaction(owner, slice, mutator)
        │  immutable next state, revision + 1
        ├──────────────► domain event(s) published on bus
        └──────────────► subscribers notified (selectors)
                              │
                              ▼
                    UI render (batched per animation frame)
```

- **No direct cross-pane writes**: `store.write(paneId, slice, next)` rejects
  any writer that is not the slice owner. Cross-pane effects happen only through
  commands handled by the owner.
- **No optimistic cross-pane state**: a pane may show a local pending indicator
  for its own command, but shared state changes only after the owner accepts the
  command. Dashboard commands explicitly render `requested` vs `confirmed`.
- **Events are facts**: handlers must not treat an event as permission to mutate
  another pane's slice; they dispatch a command to the owner instead.
- **Render batching**: store notifications are coalesced into one animation
  frame for UI subscribers. Simulation-critical handlers (e.g., trace ingest)
  subscribe directly to stream frames and never wait for a render tick.
- **Transactions**: a command handler performs at most one store transaction for
  its slice, then emits events. If validation fails, no transaction occurs and a
  structured error response is returned to the caller.

### 5.3 Ordering, revisions, and conflicts

- Every event/response carries a session-monotonic `seq`; subscribers can detect
  gaps and request a full snapshot (`*.snapshot.request` → `*.snapshot`).
- Every slice carries `revision`. Selectors compare revisions; stale async
  results are discarded if their base revision no longer matches.
- Conflicting edits to the same persisted document (e.g., two tabs) resolve
  last-writer-wins at the storage layer with a visible "reloaded from storage"
  notice; no silent merge. In-tab edits are serialized by the single owner.
- Reset is a command, not a store wipe: `simulation.reset` rebuilds the engine
  from the current board text + artifact + edge config and emits
  `simulation.state.changed` with `reason: "reset"`.

### 5.4 Streams and backpressure

High-rate data (analog samples, GPIO edges, telemetry bursts, log lines) uses
stream frames rather than the command bus:

```json
{
  "schema_version": "1.0",
  "kind": "stream",
  "seq": 1042,
  "stream": "simulation.trace",
  "time_ns": 12500000,
  "cursor": 42,
  "dropped": 0,
  "payload": {
    "channels": [{ "id": "v_out", "unit": "V" }],
    "samples": [{ "time_ns": 12400000, "values": [1.982] }]
  }
}
```

- The core worker batches samples per budget/frame (target ≤ 60 batches/s).
- Each stream has a bounded ring buffer in the worker and a bounded display
  buffer in the UI. When a consumer is slow, the worker drops the oldest
  unread batch and increments `dropped`; the UI displays a "trace dropped N
  samples" notice. Engine state and raw trace cursors are unaffected.
- Trace sample timestamps are simulation timestamps, never host timestamps.

### 5.5 Persistence and project document

```json
{
  "schema_version": "1.0",
  "project": {
    "id": "capacitive-touch-lab",
    "name": "Capacitive touch lab",
    "netlist": { "...": "§7.3" },
    "firmware": {
      "files": [{ "path": "src/main.rs", "language": "rust", "content": "..." }],
      "activeArtifact": { "kind": "elf", "sha256": "…", "size_bytes": 12345, "target": "stm32f401" }
    },
    "edge": {
      "nodeId": "01010101010101010101010101010101",
      "reportingIntervalMs": 1000,
      "peripherals": []
    },
    "server": {
      "endpoints": [{ "id": "local-mqtt", "transport": "mqtt", "mode": "simulated", "...": "…" }]
    },
    "dashboard": { "widgets": [] },
    "ui": { "activePane": "circuit", "paneSizes": {}, "collapsed": [] }
  }
}
```

- Stored in `IndexedDB` under a versioned key; `localStorage` may hold only small
  preferences. Binary artifacts are stored as `Blob`/`ArrayBuffer` with a
  SHA-256 key and are never embedded as base64 in the JSON document.
- Migrations are pure functions keyed by `schema_version`; unknown newer
  versions are rejected with a clear message rather than partially loaded.
- Export produces a zip/JSON bundle without secrets; import validates schema and
  size limits before applying.

---

## 6. Inter-pane message and event contracts

### 6.1 Envelope

```json
{
  "schema_version": "1.0",
  "kind": "command",
  "event_id": "evt_01",
  "seq": 42,
  "type": "simulation.run.request",
  "source": "shell",
  "target": "simulation",
  "time_ns": 1250000,
  "host_time_ms": 1797900000000,
  "correlation_id": "cmd_01",
  "causation_id": null,
  "payload": {}
}
```

| Field | Rules |
| --- | --- |
| `schema_version` | `"1.0"`; required on every message and persisted document |
| `kind` | `command` (intent), `event` (fact), `stream` (high-rate batch), `response` (command result) |
| `event_id` | unique string within a session; generated by sender |
| `seq` | monotonic integer per bus/worker session; gap indicates missed events |
| `type` | `<domain>.<entity>.<verb>` (e.g. `simulation.state.changed`, `edge.config.applied`) |
| `source` / `target` | one of `shell`, `runtime`, the six pane ids, or `"*"` for broadcast (events only) |
| `time_ns` | simulated time or `null` for messages not tied to simulation time; never host time |
| `host_time_ms` | optional diagnostics only; must not affect state or output |
| `correlation_id` | required on `command`/`response`; links request and result |
| `causation_id` | optional id of the event that caused this message |
| `payload` | schema defined by `type`; bounded size; no secrets |

Validation rules: unknown `kind` or pane id is rejected; `response` must match an
outstanding `correlation_id`; duplicate `event_id` is rejected; payload size
limits are enforced per type (default 256 KiB, payload inspector capped at
64 KiB per entry).

### 6.2 Delivery classes

| Class | Request/response | Ordering | Retry | Example |
| --- | --- | --- | --- | --- |
| Command | `*.request` → `*.response` (`ok` or `error`) | FIFO per source→target | Only with same `idempotency_key`; no blind retry of non-idempotent commands | `simulation.run.request` |
| Event | None | Session `seq` order | Never replayed implicitly; request snapshot after gap | `simulation.state.changed` |
| Stream | None | Per-stream `seq` + `cursor` | Consumer resumes from last cursor; worker reports drops | `simulation.trace` |
| Worker RPC | Envelope `kind: "command"`/`"response"` | FIFO in worker | Idempotent for same key within session | `engine.step` |

Command responses use:

```json
{ "ok": false, "error": { "code": "SIM_NOT_READY", "message": "load firmware before run", "retryable": false, "details": {} } }
```

Error codes are stable strings; `message` is user-safe; `details` never contains
secrets. Unhandled commands return `UNSUPPORTED_COMMAND` rather than being
silently ignored.

### 6.3 Message catalog

| Type | From → To | Payload (key fields) | Semantics |
| --- | --- | --- | --- |
| `circuit.netlist.changed` | circuit → `*` | `{revision, netlistId, schemaVersion, sha256, erc: {errors, warnings}}` | Netlist or ERC changed; simulation marks the loaded board text stale but does not auto-reset a running engine |
| `circuit.netlist.replace.request` | shell → circuit | `{netlist, baseRevision}` | Validate + ERC + commit atomically |
| `circuit.selection.changed` | circuit → `*` | `{ids}` | Highlight only; not persisted |
| `simulation.load.request` | code-editor/shell → simulation | `{artifact, board: {chipYaml, systemYaml}, options}` | Stop + rebuild engine from emitted LabWired board text (§7.4) + artifact; on failure keep previous session and return error |
| `simulation.run.request` | shell/dashboard → simulation | `{budgetNs?, maxCycles?}` | Transition ready/paused → running; resume from current state |
| `simulation.pause.request` | shell → simulation | `{}` | Pause at the next completed budget boundary |
| `simulation.step.request` | shell → simulation | `{mode: "instruction"|"source_line"|"cycles", count?}` | Only when paused/ready; advances deterministically and returns new time |
| `simulation.reset.request` | shell → simulation | `{clearTraces: true}` | Rebuild from current board text + artifact; reset clock to 0 |
| `simulation.set_input.request` | edge-device/dashboard → simulation | `{channel, value, component?}` | Validate against `list_inputs`; record in journal |
| `simulation.snapshot.request` / `restore.request` | shell → simulation | `{label?}` / `{snapshotId}` | Uses engine snapshot journal; restore is a state replacement |
| `simulation.state.changed` | simulation → `*` | `{status, timeNs, cycles, reason, artifactHash, fidelityGaps}` | Authoritative lifecycle/clock update |
| `simulation.trace` | simulation → dashboard/UI | stream frame `{channels, samples, cursor, dropped}` | Waveform/probe batches |
| `simulation.serial.output` | simulation → edge-device | `{bytes, text?, cursor}` | UART/console drain; bounded |
| `editor.file.open.request` / `save.request` | shell → code-editor | `{path, content?, baseRevision}` | Virtual file tree read/write; no host filesystem |
| `editor.diagnostics.updated` | code-editor → `*` | `{revision, diagnostics: [{severity, file, line, column, code, message, source}]}` | Debounced syntax/semantic diagnostics |
| `editor.build.request` | code-editor/shell → code-editor | `{target, files?, flags?}` | Dispatches to build worker; running simulation untouched |
| `editor.build.completed` | code-editor → `*` | `{ok, artifact?, diagnostics, cacheKey, durationMs?}` | Artifact ready; does not load it automatically |
| `editor.artifact.load.request` | code-editor/shell → simulation | `{artifact}` | Validate target vs the board chip, then `simulation.load.request` |
| `edge.config.desired` | server/dashboard → edge-device | `{nodeId, revision, intervalMs}` | Wire `DesiredConfig`; shown as desired, not applied |
| `edge.config.applied` | edge-device → `*` | `{nodeId, revision, intervalMs}` | Emitted only after the node applies; wire `AppliedConfig` |
| `edge.telemetry.publish` | edge-device → server | `{nodeId, recordId, temperatureCentiC, timeNs}` | Wire `Telemetry`; server dedupes on `(nodeId, recordId)` |
| `edge.command.request` | dashboard/server → edge-device | `{command, args, idempotencyKey}` | Allowlisted commands only; validate args |
| `edge.log` | edge-device → `*` | `{timeNs, level, source, message}` | Bounded log ring; UART log separate |
| `edge.ota.state.changed` | edge-device → `*` | `{state, version?, artifactHash?, error?}` | Inspect-only until signed OTA is implemented |
| `server.endpoint.configure.request` | shell → server | `{endpoint}` | Validate non-secret endpoint; apply atomically |
| `server.connection.request` | shell/dashboard → server | `{endpointId, action: "connect"|"disconnect"|"reconnect"}` | Simulated mode is instant; external mode requires opt-in |
| `server.connection.changed` | server → `*` | `{endpointId, status, lastError?}` | `disconnected|connecting|connected|degraded|error` |
| `server.message` | server → `*` | `{endpointId, direction, topic, qos?, payloadPreview, sizeBytes, timeNs, decoded?}` | Bounded inspector entry; secrets redacted |
| `server.http.request` / `response` | dashboard/shell ↔ server | `{method, path, headers, body?}` / `{status, headers, body}` | Mirrors fleet-server routes for simulation |
| `dashboard.widget.update.request` | shell → dashboard | `{widget}` | Validate binding and widget kind |
| `dashboard.command.request` | dashboard → edge-device/server | `{command, target, args, idempotencyKey}` | Never mutates edge/server state directly; shows pending/confirmed |
| `dashboard.command.result` | edge-device/server → dashboard | `{idempotencyKey, ok, error?}` | Correlated result; dashboard clears pending state |

### 6.4 JSON projection of the nixy-edge wire protocol

The canonical transport is `wire-protocol` Postcard binary (first byte is the
wire version; `Ack` uses version 2; `NodeId`/`RecordId` are 16 bytes). UI
messages use a lossless JSON projection:

```json
{
  "wire_version": 1,
  "message": "Telemetry",
  "payload": {
    "node": "01010101010101010101010101010101",
    "record": "0000000000000001000000000000002a",
    "temperature_centi_c": 2470
  }
}
```

- `NodeId` and `RecordId` project to 32 lowercase hex characters; decoders reject
  any other length or non-hex character.
- `DesiredConfig` and `AppliedConfig` payloads are
  `{ "node": "<32 hex>", "revision": <u32 > 0>, "interval_ms": <u32 > 0> }`.
- `Ack` carries up to 16 record IDs and requires `wire_version: 2`.
- The display projection is never used as the wire format between the core
  worker's edge and server components; they exchange the versioned frame (or an
  equivalent typed message object in the scaffold) and project only for UI/logs.

---

## 7. Circuit Pane

### 7.1 Responsibilities and state

- Render the schematic/component canvas: grid, pan/zoom, selection, marquee,
  component palette, wire drawing, pin hover/selection, undo/redo stack, and
  optional layout positions. Layout is metadata and never affects simulation.
- Own the **Circuit Netlist 1.0** JSON document and its ERC diagnostics. In the
  first prototype slice the circuit view is derived from the LabWired board
  text in `session.jsonl` (chip YAML + system manifest YAML, §7.4) and does not
  use Circuit Netlist 1.0; the netlist becomes this pane's canonical document
  only in the later editable-circuit phase.
- Map physical MCU pins to nets (`mcu_gpio` components) and expose probe targets
  (net voltage, GPIO logic level) to the Simulation pane.
- Serialize/deserialize JSON netlists and export/import the **Circuit Netlist
  1.0** JSON projection of the board text, owned on the Rust side by
  `nixy-edge` `circuit-core` (schema, canonical JSON, ERC). The netlist is not
  the simulation input: the pane **emits LabWired board text** (chip YAML +
  system manifest YAML, including the inline `cosim_models[].config.netlist_text`
  SPICE subset) from the edited netlist (§7.4) and the Simulation pane consumes
  that board text directly; `circuit-core` contains no solver and no LabWired
  adapter.
- Keep `netlist.revision` monotonic; edits mark the simulation's loaded board
  text stale and require an explicit reload/reset to take effect (no silent
  hot-swap while running).

### 7.2 Canvas and wiring model

- **Components** are placed instances with stable `id`, `kind`, `pins`, and
  kind-specific parameters. A pin is identified by `(component id, pin name)`.
- **Wires** are net membership, not freehand geometry: drawing a wire connects
  two or more pins to one `net`. Visual wire segments are rendered from a
  deterministic routing hint in `layout` (optional); connectivity comes only
  from the netlist.
- **Junctions** are implicit in net membership. Connecting two pins on the same
  net is a no-op; a net is never represented by overlapping geometry alone.
- **Pin mapping** for an MCU is explicit: each `mcu_gpio` component names its
  `mcu`, `pin` (e.g. `PA5`), `direction`, and the net on its `pad` pin. The
  board-text emitter converts this to `labwired` `board_io` bindings and to the
  co-simulation `inputs`/`outputs` routes (§7.4), deriving port/pin and ADC
  channel numbers from the pinned chip descriptor; the prototype reads
  `board_io` and `netlist_text` from the board text directly.
- **Editing rules**: invalid edits are allowed in the canvas as drafts but ERC
  blocks board-text emission and therefore `simulation.load`; diagnostics point
  to the offending element/net.
- **Undo/redo** is local to the Circuit pane and bounded; it never mutates the
  simulation directly.

### 7.3 Circuit Netlist JSON schema 1.0

Circuit Netlist 1.0 is the **JSON projection/export contract** of the LabWired
board text, owned on the Rust side by `nixy-edge`'s `circuit-core` crate
(schema, canonical JSON, ERC — no solver, no board-text parser, no WASM facade,
no LabWired adapter); this section is the contract it implements. The JS
scaffold validates the same shape for UI feedback.

The **board text** — chip YAML plus system manifest YAML, including the inline
`cosim_models[].config.netlist_text` SPICE subset — is the authoritative
simulation source of truth for the first prototype slice and is owned by
LabWired (`third_party/labwired`). The netlist is a projection of that board
text, not a simulation input and not a second source of truth. The shipped
read-only three-panel page derives its circuit view from the board text in
`session.jsonl` and does not use Circuit Netlist 1.0; the "canonical document"
role described for this schema applies to the later editable-circuit phase.

```json
{
  "schema_version": "1.0",
  "id": "rc-oscilloscope-lab",
  "title": "STM32F401 RC low-pass oscilloscope lab",
  "mcu": {
    "id": "mcu1",
    "chip": "stm32f401",
    "core_clock_hz": 84000000
  },
  "components": [
    {
      "id": "R1",
      "kind": "resistor",
      "resistance": { "value": 10000, "unit": "ohm" },
      "pins": { "a": "in", "b": "out" }
    },
    {
      "id": "C1",
      "kind": "capacitor",
      "capacitance": { "value": 0.0000001, "unit": "F" },
      "pins": { "a": "out", "b": "gnd" }
    },
    {
      "id": "GPIO_PA5",
      "kind": "mcu_gpio",
      "mcu": "mcu1",
      "pin": "PA5",
      "direction": "output",
      "pins": { "pad": "in" }
    },
    {
      "id": "GPIO_PA0",
      "kind": "mcu_gpio",
      "mcu": "mcu1",
      "pin": "PA0",
      "direction": "analog_input",
      "pins": { "pad": "out" }
    }
  ],
  "nets": [
    { "id": "in", "kind": "signal" },
    { "id": "out", "kind": "signal" },
    { "id": "gnd", "kind": "ground" }
  ],
  "probes": [
    { "id": "v_out", "kind": "net_voltage", "net": "out", "unit": "V" },
    { "id": "pa5_level", "kind": "gpio_level", "component": "GPIO_PA5", "unit": "logic" }
  ],
  "layout": {
    "R1": { "x": 160, "y": 96, "rotation": 0 },
    "C1": { "x": 360, "y": 96, "rotation": 0 }
  }
}
```

#### 7.3.1 Top-level fields

| Field | Type | Rules |
| --- | --- | --- |
| `schema_version` | string | Exactly `"1.0"` for this contract |
| `id` | string | Lowercase slug `[a-z0-9][a-z0-9-]{0,63}`; matches project id when embedded |
| `title` | string? | Display-only; ≤ 120 chars |
| `mcu` | object? | `{id, chip, core_clock_hz}`; `core_clock_hz` positive integer; required if any `mcu_gpio` exists |
| `components` | array | At least one; sorted by `id` in canonical form |
| `nets` | array | At least one; sorted by `id` in canonical form; must include a `ground` net |
| `probes` | array | May be empty; sorted by `id` in canonical form |
| `layout` | object? | Map `componentId → {x, y, rotation?}`; UI-only, ignored by simulation and ERC |

#### 7.3.2 Quantities and units

Every physical value is an explicit `{ "value": number, "unit": string }` object.
Canonical SI units only; UI may display prefixed units but must serialize SI.

| Quantity | Allowed unit | Constraint |
| --- | --- | --- |
| Resistance | `ohm` | finite, `> 0` (switch `on_resistance` may be `0`; `off_resistance > 0`) |
| Capacitance | `F` | finite, `> 0` |
| Voltage | `V` | finite; `>= 0` for logic/forward voltage; power rail nominal `> 0` |
| Time | `s` | finite, `> 0` |
| Frequency | `Hz` | positive integer for `core_clock_hz` |
| Current | `A` | finite (reserved for future sources) |

`NaN`, `Infinity`, `-0` (normalize to `0`), and string quantities such as
`"10k"` are rejected.

#### 7.3.3 Component kinds

| `kind` | Required fields | Pins | Notes |
| --- | --- | --- | --- |
| `resistor` | `resistance` | `a`, `b` | Two-terminal linear resistor |
| `capacitor` | `capacitance` | `a`, `b` | Two-terminal capacitor; initial voltage optional `initial_voltage` (`V`) |
| `voltage_source` | `voltage` | `pos`, `neg` | Independent ideal source; `voltage` may be `0` |
| `switch` | `closed` (boolean) | `a`, `b` | Optional `on_resistance` (`ohm`, default `0.01`), `off_resistance` (`ohm`, default `1e12`) |
| `diode` | — | `anode`, `cathode` | Optional `forward_voltage` (`V`, default `0.7`), `model` (string) |
| `mcu_gpio` | `mcu`, `pin`, `direction` | `pad` | `direction`: `input`, `output`, `analog_input`, `bidirectional`; optional `logic_voltage` (`V`, defaults to MCU rail) |

**Ground and power rails** are first-class nets, not two-terminal components:

- `{ "id": "gnd", "kind": "ground" }` — the reference node. At least one ground
  net is required.
- `{ "id": "vdd", "kind": "power", "voltage": { "value": 3.3, "unit": "V" } }` —
  a named supply rail with a positive nominal voltage.
- `{ "id": "out", "kind": "signal" }` — any other net.

This avoids duplicate-source errors (a rail is not also a voltage-source
component) and gives the ERC one place to resolve ground and supply conflicts.

#### 7.3.4 Probes

| `kind` | Target field | Unit | Meaning |
| --- | --- | --- | --- |
| `net_voltage` | `net` (net id) | `V` | Analog node voltage vs ground |
| `gpio_level` | `component` (`mcu_gpio` id) | `logic` | Digital logic level of the MCU pad |
| `current` | `component` (two-terminal component id) | `A` | Optional current probe through a component |

Probe IDs are unique; targets must exist; duplicate probes for the same target
and kind are rejected.

#### 7.3.5 Canonical serialization

- UTF-8 JSON, 2-space indentation, trailing newline.
- Object keys follow the schema field order shown above; optional absent fields
  are omitted (not `null`), except fields explicitly documented as nullable.
- Arrays are sorted by `id` (`components`, `nets`, `probes`); `layout` keys are
  sorted lexicographically.
- Numbers are finite JSON numbers; `-0` normalizes to `0`. The Rust
  `circuit-core` serializer is authoritative for byte-identical round-trip and
  hashing of the JSON projection; the JS scaffold's canonicalizer follows the
  same ordering rules and is tested for JS round-trip stability.
- Unknown fields are rejected by strict deserialization (no forward-compatible
  silent fields); incompatible changes require `schema_version: "1.1"` or `"2.0"`
  with a migration.

#### 7.3.6 ERC diagnostics

ERC returns an array of `{ severity: "error" | "warning", code, message,
element_id?, net_id? }`. Errors block `simulation.load`; warnings are shown in the
Circuit pane but do not block. Minimum checks:

| Code | Severity | Condition |
| --- | --- | --- |
| `E_DUPLICATE_ID` | error | Duplicate id across components, nets, and probes |
| `E_UNKNOWN_NET` | error | Component pin references a net id not declared in `nets` |
| `E_DANGLING_NET` | error | A `signal` net has fewer than two connected pins |
| `E_EMPTY_NET` | error | A net has no connected pins (including ground/power) |
| `E_MISSING_GROUND` | error | No `ground` net, or the ground net is unconnected |
| `E_INVALID_VALUE` | error | Missing/non-finite/out-of-range quantity, wrong unit, non-positive where required |
| `E_UNKNOWN_MCU` | error | `mcu_gpio` references an unknown `mcu`, or `mcu` is absent |
| `E_UNKNOWN_PROBE_TARGET` | error | Probe references an unknown net/component or mismatched kind |
| `E_VOLTAGE_SOURCE_CONFLICT` | error | Two ideal voltage sources on the same net pair with different voltages, or a source value disagrees with a declared power rail it spans |
| `E_POWER_GROUND_SHORT` | error | Zero-resistance path (closed switch or `0 ohm` resistor) directly between a `power` net and `ground` |
| `E_DUPLICATE_PROBE` | warning | Two probes observe the same target with the same kind |
| `W_UNUSED_COMPONENT` | warning | A component has no connection to a signal path (advisory) |

The Rust `circuit-core` crate owns the authoritative ERC implementation and
golden fixtures for the Circuit Netlist 1.0 JSON projection; the JS scaffold
mirrors the blocking checks used by the UI. ERC applies to the projection, not
to simulation: the prototype's simulation path is LabWired board text and runs
no ERC.

### 7.4 Board-text emission contract (editable-circuit session input)

**Status: decided (task `t_a21f654e`); implemented in `src/playground/board-text.mjs`
with emission goldens in `playground.test.mjs` and a native LabWired parse check
(task `t_9de3a760`).**

**Decision.** The editable-circuit engine session is **board-text-driven**: the
Circuit pane emits LabWired board text — chip YAML plus system manifest YAML,
including the inline `cosim_models[].config.netlist_text` SPICE subset — from
the edited Circuit Netlist 1.0 document, and the Simulation pane hands those
two YAML strings to `WasmSimulator::new_from_config(systemYaml, chipYaml,
firmware, blobs)`. The netlist is never a session input, and no
netlist-to-manifest adapter exists or is planned.

Why not a netlist-driven session (rejected):

- `labwired-wasm` has no netlist entry point: its only config constructor is
  `new_from_config(system_yaml, chip_yaml, firmware, blobs)`, so a netlist-driven
  session would still have to emit exactly these two YAML texts.
- There is no owner for a netlist→manifest adapter: `nixy-edge`
  `crates/circuit-core` is narrowed to the Circuit Netlist 1.0 JSON contract
  (schema, canonical JSON, ERC — no solver, no adapter, no board-text parser),
  and putting LabWired board-format knowledge (manifest schema, SPICE subset,
  route grammar, chip descriptors) in `nixy-edge` or `centameta.com` duplicates
  LabWired's own board-text compiler outside LabWired.
- The projection is lossy in the wrong direction: Circuit Netlist 1.0 models
  six kinds (§7.3.3), while LabWired's `adapter: analog` engine also solves
  inductors, mutual inductance, current sources, BJTs, JFETs, MOSFETs,
  dependent sources, and op-amps/comparators. Making the netlist the session
  input would cap the playground at six kinds and require dropping or guessing
  the rest.
- The scaffold's `netlistToLabwiredManifest` is not a usable adapter: it emits
  `board_io.pin` as a pad-label string and `signal: "in"` where LabWired's
  `BoardIoBinding` requires `pin: u8` and `signal: output|input` with `kind` in
  `led|button|adc_input|pwm_output|i2c_device|spi_device|uart_device`; it emits
  `inputs`/`outputs` as arrays where `CosimModelConfig` requires maps; its
  switch line (`S1 a b 1 0.01 1e12`) and diode line (`D1 a k DEFAULT 0.7`) are
  not in LabWired's SPICE subset (`S<name> n1 n2 <ctrl> ron=<r> roff=<r>`,
  `D<name> n+ n- <model>`); and it uses component ids as SPICE element names,
  which only parse when the id happens to start with the element letter.

**Ownership.** The emitter lives in `centameta.com`
(`src/playground/board-text.mjs`, task `t_9de3a760`) and is owned by
the Circuit pane: `toBoardText(netlist, options) -> { chipYaml, systemYaml }`
replaces `toManifest()`. `netlistToLabwiredManifest` in `contracts.mjs` is
**retired** (removed in task `t_9de3a760`), not repurposed: it is a mock-shape
projection, not a manifest, and the mock adapter switches to the board-text
session input (§8.2). LabWired owns the board schema the emitter targets;
`nixy-edge` `circuit-core` keeps owning only the netlist JSON projection.
Upstream LabWired's canvas compiler (`@labwired/board-config` `compile()`,
which emits `board_io`/`external_devices`/`cosim_models` for its diagram
catalog) is the reference implementation, but `packages/` is not vendored in
`third_party/labwired` or the Centameta LabWired fork, so v1 implements the
six-kind subset below; if the subtree ever vendors `packages/`, reusing that
compiler is preferred over growing this emitter.

**Preconditions and failure modes** (all checked before any engine call):

| Condition | Failure |
| --- | --- |
| `validateNetlist(netlist)` fails | `E_NETLIST_SCHEMA` (details: validation errors) |
| `runERC(netlist)` has any `error` diagnostic | `E_ERC` (details: error diagnostics) |
| no `mcu` section | `E_UNSUPPORTED_NETLIST` |
| `mcu.chip` not in the pinned chip catalog, or a `mcu_gpio.pin` pad not resolvable in that chip descriptor | `E_UNSUPPORTED_NETLIST` |
| more than one `ground` net (would silently tie them at node `0`) | `E_UNSUPPORTED_NETLIST` |
| more than one distinct `power` net nominal voltage (the analog model has one `vdd`) | `E_UNSUPPORTED_NETLIST` |
| an `analog_input` pad absent from the chip descriptor's `analog_pins:` map | `E_UNSUPPORTED_NETLIST` |
| chip descriptor lacks `gpio_output_ohms` for a driven pad | `E_UNSUPPORTED_NETLIST` |
| diode carrying `forward_voltage` (no exact built-in card) | `E_UNSUPPORTED_NETLIST` |
| `current` probe on a resistor, capacitor, or switch (no SPICE branch current) | `E_UNSUPPORTED_NETLIST` |
| no `net_voltage` or `current` probe (`config.probes` would be empty; LabWired's analog adapter refuses that) | `E_UNSUPPORTED_NETLIST` |

No silent approximation: a construct the emitter cannot express exactly fails
with `E_UNSUPPORTED_NETLIST` before engine load.

**Chip YAML.** `chipYaml` is the chip descriptor vendored verbatim in the
playground's pinned chip catalog (`src/playground/chips/<chip>.json`, carrying
the LabWired `configs/chips/<chip>.yaml` text plus its pad metadata:
`analog_pins:`, `gpio_output_ohms`, `io_voltage_v`, `cpu_hz`, `name`). It is
never generated. The netlist `mcu.chip` names the catalog entry (`stm32f401` →
the `configs/chips/stm32f401.yaml` descriptor whose `name` is `stm32f401re`);
`artifact.target` (§9.5) is compared against that catalog id.

**System manifest YAML** (deterministic field order, 2-space indent, trailing
newline; strings quoted as needed):

```yaml
schema_version: "1.0"
name: "<netlist.id>"
chip: "<chip catalog id>"
cpu_hz: <n>                 # only when mcu.core_clock_hz != descriptor cpu_hz
external_devices: []
board_io: [...]
cosim_models:
  - id: "circuit"
    adapter: "analog"
    step_ns: <analogStepNs> # emission option; default 100000
    inputs: {...}
    outputs: {...}
    config:
      vdd: <nominal V>      # the power net's voltage, 3.3 when none declared
      netlist_text: |
        ...
      probes: {...}
      sources: {...}
```

- `cpu_hz` is `SystemManifest.cpu_hz`, LabWired's board-level clock override
  for `ChipDescriptor::cpu_hz`; it is omitted when it equals the descriptor's.
- `board_io` has one `BoardIoBinding` per `mcu_gpio`, derived from the chip
  catalog (never hand-written); `id` is the `mcu_gpio` component id, so a
  `gpio_level` probe names its binding directly:
  - `output` / `bidirectional`: `{id, kind: led, peripheral: gpio<port>, pin:
    <n>, signal: output, active_high: true}` (`PA5` → `gpioa`, `5`).
  - `input`: `{id, kind: button, peripheral: gpio<port>, pin: <n>, signal:
    input, active_high: true}`.
  - `analog_input`: `{id, kind: adc_input, peripheral:
    analog_pins[pad].peripheral, pin: analog_pins[pad].channel, signal: input,
    active_high: true}` (the channel comes from the chip descriptor's
    `analog_pins:`, e.g. `PA0 → adc1, 0`; it is never defaulted to 0).
- `inputs` / `outputs` are route maps keyed by model-local names:
  - driven pad `p` (`output`/`bidirectional`): `inputs: {drv_<p>:
    board.gpio_pad.<p>, ctl_<p>: board.gpio_driven.<p>}`, `sources: {drv_<p>:
    Vdrv_<p>}`; `bidirectional` also adds `outputs: {in_<p>:
    board.gpio_in.<p>}`.
  - `input` pad `p`: `outputs: {in_<p>: board.gpio_in.<p>}`.
  - `analog_input` pad `p`: `outputs: {<alias>: board.analog.<p>_volts}` (alias
    is the matching probe id when present, otherwise `adc_<p>`).
  - netlist `switch` component `id`: `inputs: {sw_<id>: ui.<id>.closed}`; the
    declared `closed` value is applied with `set_input` before the first step
    because `ui.*` routes start at 0. Board text carries no initial switch
    state, so the Simulation pane seeds it on load and on reset from the
    circuit store's declared `closed` value (`sw_<id>` channel name).
- `netlist_text` (the SPICE subset of LabWired's in-core analog engine), one
  line per non-`mcu_gpio` component in canonical `id` order; ground net → node
  `0`, every other net → its net id as the node name. SPICE element names are
  derived as `<letter><component id>` (`R1`, `Cload`, `Vsrc`, `Ssw`, `Dled`)
  and never reuse the raw id, so the mapping is stable for any §7.3.3 id:

  | Kind | Line |
  | --- | --- |
  | `resistor` | `R<id> <a> <b> <ohms>` |
  | `capacitor` | `C<id> <a> <b> <F> [ic=<V>]` (`initial_voltage`) |
  | `voltage_source` | `V<id> <pos> <neg> dc <V>` |
  | `switch` | `S<id> <a> <b> sw_<id> ron=<on_resistance ?? 0.01> roff=<off_resistance ?? 1e12>` |
  | `diode` | `D<id> <anode> <cathode> <model ?? "D">` (LabWired built-in card) |
  | `mcu_gpio` (driven) | `Vdrv_<p> drv_<p> 0 dc 0` + `Sdrv_<p> drv_<p> <net> ctl_<p> ron=<gpio_output_ohms> roff=1e12` |

  Values are written in SI with `spiceNumber`; `mcu_gpio` components whose
  direction is `input`/`analog_input` add no SPICE element (their net is
  driven/observed through `outputs`).
- `probes`: `net_voltage` → `<probe id>: "v(<node>)"`; `current` → `<probe id>:
  "i(<element>)"` (only voltage sources and diodes carry a branch current;
  others fail with `E_UNSUPPORTED_NETLIST`); `gpio_level` probes are not SPICE
  probes — they observe the `board_io` binding id and add no `config.probes`
  entry.
- The emitter is pure and deterministic: the same canonical netlist and options
  produce byte-identical `chipYaml` and `systemYaml` (the session fingerprint
  hashes both).

**Lossiness in the other direction.** Importing board text into the Circuit
pane is not part of this contract and remains unbuilt. Board text using
LabWired kinds outside §7.3.3 (inductors, mutual inductance, BJTs, JFETs,
MOSFETs, dependent sources, op-amps/comparators) cannot be represented as a
Circuit Netlist 1.0 document and must be refused with `E_UNSUPPORTED_NETLIST`
rather than dropped or guessed; editing those kinds needs a later
`schema_version` bump. (This is the `E_UNSUPPORTED_NETLIST` failure mode the
earlier draft placed on a netlist→manifest adapter.)

**Conformance.** Emitted board text must parse as LabWired's `ChipDescriptor`
and `SystemManifest` (serde) and its `netlist_text` must parse with
`labwired_core::analog::netlist::parse_netlist`; the cross-repo check (native
`labwired test` or an xtask parse) runs outside this repository's static page.

Native check recorded by task `t_9de3a760` against the in-tree LabWired CLI
(`cargo build -p labwired-cli`, no edits to `third_party/labwired` or
`nixy-edge`): `labwired cosim-step system.yaml --steps 3 --set
board.gpio_pad.pa5=3.3 --set board.gpio_driven.pa5=true --json` parses the
manifest and inline SPICE subset and routes `board.analog.pa0_volts`
(0.311 / 0.593 / 0.848 V); `labwired run --chip chip.yaml --firmware <elf>
--max-steps 200` parses the emitted chip descriptor; `labwired run --system
system.yaml --firmware <elf> --max-steps 2000` resolves `chip: "stm32f401"`
from the catalog and runs.

---

## 8. Simulation Pane

### 8.1 Responsibilities

- Own the engine session lifecycle and the authoritative simulated clock.
- Provide transport controls: **Run**, **Pause**, **Step** (instruction, source
  line, or N cycles), **Reset**, and **Load artifact**.
- Present waveform/signal probing (analog traces, digital GPIO edges, serial
  output), fidelity gaps, and performance metrics.
- Enforce determinism: the engine sees only commands and inputs; UI scheduling
  never changes results.

### 8.2 Engine adapter interface

```ts
interface LabwiredEngineAdapter {
  readonly abi: { name: "labwired-wasm"; version: string; schemaVersion: "1.0" };
  capabilities(): EngineCapabilities; // analog, world, flex, snapshots, mqttFabric, ...
  createSession(input: {
    firmware: Uint8Array;
    board: { chipYaml: string; systemYaml: string }; // board text emitted per §7.4
    options: { maxCyclesPerBudget: number; analogStepNs?: number };
  }): Promise<EngineSession>;
}

interface EngineSession {
  stepBudget(request: { cycles?: number; durationNs?: number }): Promise<StepResult>;
  stepSingle(): Promise<StepResult>;
  pause(): Promise<void>;
  reset(): Promise<void>;
  state(): EngineState; // { status, timeNs, cycles, pc, fidelityGaps }
  listInputs(): Promise<InputChannel[]>;
  setInput(input: { channel: string; value: number; component?: string }): Promise<void>;
  readTrace(cursor: number, maxSamples: number): Promise<TraceBatch>;
  readAnalogChannels(): Promise<AnalogChannel[]>;
  drainSerial(): Promise<Uint8Array>;
  inspectMqttFabric(limit: number): Promise<MqttFabricEntry[]>;
  snapshot(label?: string): Promise<{ id: number; label?: string }>;
  restore(id: number): Promise<void>;
  dispose(): Promise<void>;
}
```

The session input is **board text**, never a Circuit Netlist 1.0 document:
`board.chipYaml` and `board.systemYaml` are the two YAML texts emitted by the
Circuit pane (§7.4), passed through unchanged. The scaffold provides a mock
adapter for contract tests and asserts the method surface for the real
`labwired-wasm` adapter. The real adapter maps:

| Adapter call | `labwired-wasm` call | Notes |
| --- | --- | --- |
| `createSession` | `WasmSimulator::new_from_config(systemYaml, chipYaml, firmware, blobs)` / `WasmWorld::new_from_resolved` | Firmware bytes + emitted chip/system YAML text (§7.4); world variant for multi-node |
| `stepBudget` | `step_batch(max_cycles)` / `WasmWorld.step_batch(rounds)` | Budgets bounded; `AdvanceRequest` semantics stay inside engine |
| `stepSingle` | `step_single()` | Instruction-level step; source-line step uses source-debug APIs |
| `readTrace` | `analog_channels`, `analog_trace_snapshot(cursor)`, `air_trace_snapshot`, `bus_trace_snapshot`, `uart_trace_snapshot` | Map to normalized probe channels; preserve timestamps |
| `setInput` / `listInputs` | `set_input` / `set_inputs` / `list_inputs`; `set_board_io_input` for GPIO | Engineering units; validate channel names |
| `drainSerial` | `drain_uart_output()` / `drain_rtt_output()` | Bounded drain; feed Edge Device serial hook |
| `inspectMqttFabric` | `mqtt_fabric_has_publish`, `mqtt_fabric_last_payload`, `mqtt_fabric_inspect` | Inspection only; Server pane owns broker semantics |
| `snapshot` / `restore` | `snapshot_save` / `snapshot_list` / `snapshot_restore` | Journaled; restore replaces engine state and clock |
| `reset` | Recreate session from the same board text + artifact | Deterministic cold start; clears traces |
| Flex scripts | `WasmFlexRuntime` | Optional test/replay mode; no UI logic |

Engine capabilities are reported explicitly (`analog`, `world`, `flex`,
`snapshots`, `mqttFabric`, `sourceDebug`, `maxTraceRate`); the UI disables
controls that the loaded engine/build does not support instead of faking them.

### 8.3 Lifecycle state machine

```text
        ┌──────────┐  load ok   ┌────────┐  run   ┌─────────┐
        │  idle    │───────────►│ ready  │───────►│ running │
        └──────────┘            └────────┘◄───────└─────────┘
             ▲                     ▲  pause      │  pause
             │ reset/dispose       │             ▼
             │                  ┌────────┐  run  ┌─────────┐
             └──────────────────│ reset  │◄──────│ paused  │
                                └────────┘       └─────────┘
             any ── fatal ──► failed ── reset ──► ready
```

- `idle` → `ready`: netlist ERC clean + board text emitted (§7.4) + artifact
  loaded + engine session built.
- `ready` → `running`: `simulation.run`; worker loops bounded budgets.
- `running` → `paused`: `simulation.pause`; completes the in-flight budget, then
  stops at a deterministic boundary.
- `paused` → `running`: resume from the same state.
- `paused`/`ready` → `step`: one instruction/source line/N cycles, then remains
  `paused` (or `ready` if never run) with updated time.
- `reset`: dispose/recreate the engine; `timeNs = 0`, traces cleared, artifact
  revalidated and board text re-emitted from the current netlist; failure goes
  to `failed`.
- `failed`: terminal until a successful reset/load; `lastError` is structured
  and fidelity gaps remain visible.
- Loading a new artifact or board text while `running` requires an explicit
  stop; `simulation.load` stops and rebuilds atomically, and on failure restores
  the previous session handle if it is still restorable, otherwise `failed` with
  the old artifact hash retained for diagnosis.

### 8.4 Controls and keyboard

- Run (`Space` when focus is in the Simulation pane), Pause, Step, Reset, and a
  speed/budget selector (e.g., 1×, 4×, max) that only changes how many cycles are
  requested per host frame, never the engine's time base.
- Transport controls are disabled with explanatory tooltips when state or
  capabilities do not allow them (e.g., Step while running).
- Run/pause/reset are also reachable from the top bar and command palette.

### 8.5 Clock and tick synchronization

- The engine is the clock authority. `time_ns` is an integer; cycles are derived
  from the MCU clock (`time_ns = floor(cycles × 1e9 / core_clock_hz)`) when the
  engine reports cycles only, and the engine's reported `time_ns` wins when
  analog/world cosimulation is active (analog `step_ns` boundaries).
- **Host pacing**: the core worker requests a budget per scheduler tick (e.g.,
  `min(16_000 ns-equivalent cycles, maxCyclesPerBudget)`), completes it, then
  yields to process UI messages. Wall-clock time only limits how much work is
  requested per tick; it is never written into engine state, traces, or telemetry
  timestamps.
- **UI rendering**: traces arrive as stream batches keyed by `time_ns`; the
  waveform view renders at most one decimated batch per animation frame and
  never blocks engine progress. Decimation preserves min/max per pixel and keeps
  raw samples available for zoom/probe export.
- **Pause semantics**: pause takes effect at a completed budget boundary. The
  pane shows `pausing…` until the worker acknowledges, so the displayed time
  always matches a committed boundary.
- **Replay**: the worker records the command/input journal with simulated
  timestamps; replaying the journal from reset with the same artifact must
  produce identical traces. `snapshot`/`restore` use the engine's journal.

### 8.6 Probing and waveform presentation

- Channels are normalized to `{id, label, unit, kind: "analog"|"logic"|"event"}`;
  values are finite numbers; digital logic uses `0`/`1` (or `null` for unknown).
- The trace view supports channel toggles, cursor readout, time-window zoom,
  pause-on-trigger (future), and CSV export of the visible window. Every export
  records netlist revision, artifact SHA-256, clock, and simulated time range.
- Serial/console output is a separate text view fed by `drainSerial`; bytes are
  decoded as UTF-8 with replacement characters, capped, and mirrored to the Edge
  Device pane's serial hook.
- Fidelity gaps reported by LabWired (`fidelity_gaps`, supply status) are shown
  in the Simulation pane and status bar; they are not hidden behind a "validated"
  claim.

---

## 9. Code Editor Pane

### 9.1 Responsibilities

- Provide a virtual firmware project: read/write file tree, file creation,
  rename/delete (with confirmation), dirty buffers, save/revert, and language
  detection for C (`c`), headers (`h`), Rust (`rs`), linker scripts (`ld`),
  manifests (`toml`, `yaml`, `json`), and prebuilt artifacts (`elf`, `bin`, `hex`).
- Edit firmware source with syntax highlighting, bracket matching, search, and
  inline diagnostics. The editor component is a UI choice; the contract is the
  document model, diagnostics schema, and build/load handoff.
- Compile C/Rust into an artifact targeting the simulated MCU, and load that
  artifact into the Simulation pane.

### 9.2 File tree and document model

```json
{
  "files": [
    { "path": "src/main.rs", "language": "rust", "revision": 7, "dirty": true, "sizeBytes": 2048 }
  ],
  "openFile": "src/main.rs",
  "buffers": { "src/main.rs": "…" },
  "lastBuild": { "status": "idle" }
}
```

- Paths are POSIX-style relative paths under a virtual root, normalized with
  `..` and leading `/` rejected; max path length 256, max files 512, max total
  source size 4 MiB per project (configurable, enforced with a clear error).
- Writes use `baseRevision` compare-and-swap. A save returns the new revision;
  conflicts return `E_FILE_REVISION_CONFLICT` and preserve the user's buffer.
- Binary artifacts are stored separately in the artifact cache keyed by SHA-256,
  not as text buffers.
- No host filesystem access. Import/export uses the browser file picker/download
  with explicit user action; persisted projects live in IndexedDB.

### 9.3 Diagnostics

Diagnostics use a uniform shape independent of source language:

```json
{
  "severity": "error",
  "file": "src/main.rs",
  "line": 42,
  "column": 13,
  "endLine": 42,
  "endColumn": 20,
  "code": "E0425",
  "message": "cannot find value `foo` in this scope",
  "source": "rustc"
}
```

- **Syntax diagnostics** update on a debounce (e.g., 250 ms) from the editor's
  parser/worker; they never block typing.
- **Build diagnostics** come from the build worker with the same schema plus
  `source: "rustc"|"clang"`; build diagnostics replace the build-diagnostic set
  but do not erase independent syntax diagnostics.
- Severity is `error | warning | info | hint`; clicking a diagnostic focuses the
  file/position. Diagnostics are cleared/recomputed when the file changes.

### 9.4 Build worker and toolchain contract

```ts
interface BuildRequest {
  schema_version: "1.0";
  project_id: string;
  target: { mcu: string; chip: string; arch: "arm"|"riscv"|"xtensa"|"avr" };
  files: { path: string; content: string }[];
  flags?: string[];
  toolchain: { id: string; version: string };
}

interface BuildResult {
  ok: boolean;
  artifact?: {
    kind: "elf" | "bin" | "hex";
    bytes: Uint8Array; // transferred, not cloned
    sha256: string;
    sizeBytes: number;
    target: string;
  };
  diagnostics: Diagnostic[];
  stdout: string;
  stderr: string;
  cacheKey: string;
  durationMs?: number;
}
```

- The build worker hosts a pinned compiler toolchain compiled to WASM (e.g.,
  Clang/LLVM for C, rustc/rustup WASM-compatible toolchain for Rust) or accepts
  a prebuilt artifact import when no toolchain is available. A remote compile
  service is **not** part of v1; if added later it must be opt-in, credential-free
  in project state, and clearly labeled as non-local.
- Builds run in the build worker with no network access, bounded CPU/memory, and
  a timeout; cancellation terminates the worker and respawns it.
- Cache key = SHA-256 of canonical `{target, files sorted by path, flags,
  toolchain id/version}`. A cache hit returns the stored artifact without
  recompiling; the artifact hash is still verified.
- Build failure never modifies the running simulation. On success the pane
  emits `editor.build.completed` and offers **Load into simulation**; loading is
  a separate explicit command (`editor.artifact.load.request`).

### 9.5 Artifact loading handoff

1. Code Editor validates the artifact target (`elf` machine/arch, entry point)
   against the board chip (`netlist.mcu.chip` catalog id / `arch`); mismatch
   returns `E_ARTIFACT_TARGET_MISMATCH`.
2. It sends `simulation.load.request` with `{artifact, board: {chipYaml,
   systemYaml}, options}`; the board text is emitted from the netlist (§7.4).
3. Simulation stops the current session, rebuilds the engine from the board
   text + artifact, and emits
   `simulation.state.changed` with `artifactHash` and `status: "ready"` (or
   `failed` with a structured error).
4. On failure, the previous artifact remains recorded in the editor and the
   simulation shows the load error; the user can fix the artifact and retry.

The firmware binary is executed unmodified; the simulator never injects hooks
into source or binary.

---

## 10. Edge Device Pane

### 10.1 Virtual hardware boundary

The Edge Device pane models the device side of the `nixy-edge` architecture
inside the browser. It is the boundary between the simulated MCU's pins/UART and
the network/server side:

```text
LabWired MCU pins/UART ──► virtual peripherals (GPIO, ADC, sensor models)
                              │
                              ├─► serial telemetry hook (UART frames / console)
                              ├─► MQTT/edge transport hook (simulated link)
                              └─► OTA/config state + device log
```

- **Virtual peripherals** expose deterministic inputs to the MCU (buttons,
  sensors, ADC channels, NTC/temperature, switch/finger pad) through LabWired's
  `set_input`/`set_board_io_input` surface. Each input has a stable channel name,
  unit, range, and current value; changes are recorded in the command journal so
  replay is exact.
- **Serial hook**: `simulation.serial.output` bytes are decoded with a bounded
  framing decoder (COBS + versioned wire frame, or newline-delimited debug lines
  when the firmware emits text) and presented in the device log/serial console.
  Framing errors are counted and shown; raw bytes remain inspectable.
- **MQTT hook**: publishes/receives the same `wire-protocol` message types used
  by `nixy-edge`; the Server pane is the broker/backend endpoint. The device
  never talks to a real broker unless the user explicitly configures an external
  endpoint in the Server pane.

### 10.2 Alignment with `nixy-edge`

| `nixy-edge` concept | Playground representation |
| --- | --- |
| `NodeId([u8;16])` | `nodeId` as 32 hex chars in UI/state; 16 bytes on the wire |
| `RecordId([u8;16])` | `recordId` 32 hex chars; boot-scoped prefix + sequence semantics preserved for dedupe |
| `Reading { node, record, temperature_centi_c }` | Telemetry row `{nodeId, recordId, temperatureCentiC}`; temperature fixed-point in hundredths of °C |
| `ReportingConfig { node, revision, interval_ms }` | `{nodeId, revision, intervalMs}`; revision and interval must be positive |
| `DesiredConfig` vs `AppliedConfig` | `edge.desiredConfig` vs `edge.appliedConfig`; applied only after node confirms |
| Zenoh keys `bench/nodes/telemetry`, `bench/gateway/telemetry`, `bench/nodes/config`, `bench/nodes/config-applied` | MQTT topic map in §11.4; same message semantics |
| Fleet `GET /readings` + `x-telemetry-status` | Server pane HTTP mock and dashboard freshness indicator |
| `Ack` (wire v2) | Optional durable-ack display in the payload inspector; no durable storage in v1 |

### 10.3 Configuration and OTA inspection

- **Config state** shows `desired` (requested revision/interval, requester,
  timestamp) and `applied` (confirmed revision/interval, confirmation timestamp)
  side by side. A pending desired config is visibly pending; it is never shown
  as applied. Applying a higher revision updates the telemetry cadence; stale or
  equal revisions are rejected/ignored and recorded in the log.
- **OTA state** is inspection-first for v1: `{channel, version, artifactHash,
  state: "idle"|"available"|"downloading"|"verifying"|"pending_reboot"|
  "applied"|"failed", error?}`. Signed artifact verification and rollback are
  future milestones (matching `nixy-edge` M4); the UI must label the current
  state as simulated/unverified until that boundary exists.
- **Device logs**: bounded ring (e.g., 500 entries) of `{timeNs, level, source,
  message}`; sources include `mcu`, `serial`, `network`, `config`, `ota`.
  Messages are rendered as text (never HTML); long lines are truncated with an
  explicit marker.

### 10.4 Interface

- Commands: `edge.set_input`, `edge.connect`/`disconnect` (serial/MQTT link),
  `edge.apply_config` (internal, after receiving desired), `edge.publish_telemetry`
  (from node model/serial hook), `edge.command` (allowlisted dashboard commands),
  `edge.reset`.
- Events: `edge.state.changed`, `edge.telemetry.published`, `edge.config.desired`,
  `edge.config.applied`, `edge.log`, `edge.ota.state.changed`.
- Allowlisted device commands for v1: `set_reporting_interval` (positive ms),
  `set_input` (known virtual channel/range), `request_snapshot` (diagnostic).
  Unknown commands return `E_UNKNOWN_DEVICE_COMMAND`; no arbitrary code execution.

---

## 11. Server Pane

### 11.1 Responsibilities

- Represent the simulated cloud broker/backend that the Edge Device connects to:
  in-memory MQTT broker and HTTP API endpoints, connection status controls, and
  a payload inspector.
- Mirror `nixy-edge` fleet-server semantics so the playground behaves like the
  real bench: telemetry freshness (`waiting`/`live`/`stale` with a 5 s stale
  threshold), dedupe on `(NodeId, RecordId)`, and desired-vs-applied config.
- Never require or store live credentials; external endpoints are opt-in.

### 11.2 Endpoint configuration

```json
{
  "id": "local-mqtt",
  "transport": "mqtt",
  "mode": "simulated",
  "host": "127.0.0.1",
  "port": 1883,
  "tls": false,
  "topicPrefix": "centameta/v1",
  "clientId": "playground-server",
  "authRef": null
}
```

| Field | Rules |
| --- | --- |
| `id` | unique slug within the project |
| `transport` | `mqtt` or `http` (Zenoh is represented by the simulated broker in v1; external Zenoh is out of scope) |
| `mode` | `simulated` (default, no socket) or `external` (explicit opt-in) |
| `host` / `port` | hostname/IPv4/IPv6 literal + port 1–65535; `simulated` ignores network resolution and never opens a socket |
| `tls` | boolean; external non-loopback endpoints should require `tls: true` (warning otherwise) |
| `topicPrefix` | non-empty, no wildcards/whitespace, max 64 chars |
| `clientId` | non-empty, max 64 chars |
| `authRef` | optional opaque reference resolved from a runtime vault/env; never a secret value |

**Secret rejection**: fields named `password`, `passwd`, `token`, `secret`,
`apiKey`, `api_key`, `authorization`, or `credentials` are rejected anywhere in
an endpoint object with `E_SECRET_FIELD_REJECTED`. The UI shows only `authRef`
names. External mode requires a confirmation dialog that states the endpoint is
not sandboxed, and the default project has only `simulated` endpoints.

### 11.3 Connection state machine and controls

```text
disconnected ──connect──► connecting ──ok──► connected
      ▲                        │                 │
      │                     error              error/degraded
      │                        ▼                 ▼
      └────disconnect────── error ◄────────── degraded
```

- Controls: Connect, Disconnect, Reconnect, endpoint edit/remove, clear payload
  log, pause inspector.
- Simulated connections transition `disconnected → connected` on the next
  worker tick (or immediately with an ack) and report deterministic state.
- External connections are attempted only after opt-in; failures surface as
  `error` with a sanitized message (no credentials/URLs with secrets).
- Status badges appear in the top bar and Server pane; dashboard freshness is
  derived from server telemetry status, not from the connection badge alone.

### 11.4 Topic map and payload rules

MQTT topics (v1, prefix configurable):

| Message | Topic | Direction | Encoding |
| --- | --- | --- | --- |
| Telemetry | `{prefix}/nodes/{nodeIdHex}/telemetry` | Edge → Server | `wire-protocol` frame (version byte + Postcard `Message::Telemetry`) |
| Desired config | `{prefix}/nodes/{nodeIdHex}/config/desired` | Server → Edge | `Message::DesiredConfig` |
| Applied config | `{prefix}/nodes/{nodeIdHex}/config/applied` | Edge → Server | `Message::AppliedConfig` |
| Ack | `{prefix}/nodes/{nodeIdHex}/ack` | Edge → Server | `Message::Ack` (wire v2) |
| Gateway telemetry (optional) | `{prefix}/gateways/{gatewayId}/telemetry` | Gateway → Server | Same telemetry frame; `nodeId` inside payload identifies the source |

- QoS mapping: telemetry/config = QoS 1 (at-least-once) in simulated broker,
  deduplicated by `(nodeId, recordId)` for telemetry and by `(nodeId, revision)`
  for config; inspector displays QoS and duplicate flags.
- Retained messages are not used for telemetry; config may be retained per node
  in the simulated broker, with the node applying only a higher revision.
- HTTP mock routes mirror `nixy-edge` fleet-server:
  - `GET /readings` → JSON array of readings with `x-telemetry-status:
    waiting|live|stale` and `cache-control: no-store`.
  - `POST /config` → body `{node: [u8;16] | hex string, revision: u32,
    interval_ms: u32}`; validates positive revision/interval, publishes desired
    config, returns the desired config.
  - `GET /config` → only node-confirmed applied configs.
- Payload inspector: bounded ring (e.g., 200 entries), each
  `{seq, timeNs, direction, topic, qos?, sizeBytes, payloadPreview, decoded?}`.
  Preview is capped (e.g., 64 KiB), rendered as text/hex/JSON (never HTML), and
  redacts values matching configured secret patterns.

---

## 12. Dashboard Pane

### 12.1 Responsibilities

- Render live telemetry visualization driven by Server/Edge streams: gauges,
  stat tiles, sparklines, time-series charts, tables, and log views.
- Provide bidirectional command triggers back to the Edge Device (and Server),
  with explicit requested/confirmed state.
- Never own or mutate telemetry data; it owns only widget definitions, bindings,
  layout, and command status.

### 12.2 Widget model

```json
{
  "id": "temperature-gauge",
  "kind": "gauge",
  "title": "Temperature",
  "binding": {
    "source": "server",
    "stream": "telemetry.temperature_centi_c",
    "transform": "centi_to_c",
    "unit": "°C"
  },
  "range": { "min": 0, "max": 50 },
  "thresholds": [
    { "value": 35, "severity": "warn" },
    { "value": 45, "severity": "error" }
  ],
  "layout": { "x": 0, "y": 0, "w": 3, "h": 2 }
}
```

| `kind` | Data shape | Notes |
| --- | --- | --- |
| `stat` | scalar + unit + quality | Latest value, delta optional |
| `gauge` | scalar + range + thresholds | Accessible numeric readout required |
| `sparkline` | recent N samples | No axes; min/max labels |
| `time_series` | `{timeNs, value}` samples | Windowed, decimated for display |
| `table` | latest readings per node | Dedupe by `(nodeId, recordId)` |
| `log` | bounded event/log lines | Text only, no HTML |

Bindings name a source (`edge` or `server`) and a stream selector; allowed
selectors are declared by the source contract (`telemetry.temperature_centi_c`,
`telemetry.rate`, `edge.log`, `server.message`, etc.). Unknown bindings are
rejected at configuration time with `E_UNKNOWN_STREAM`. `transform` is a named
pure function from an allowlist (`identity`, `centi_to_c`, `bytes_to_kib`,
`ms_to_s`), never arbitrary code.

### 12.3 Live rendering and freshness

- The pane subscribes to normalized samples:
  `{schema_version, seq, time_ns, source, nodeId?, metric, value, unit, quality}`.
  Samples are appended to bounded per-widget buffers; charts decimate to pixel
  width while preserving min/max and latest value.
- Freshness is derived from the Server pane's telemetry status
  (`waiting`/`live`/`stale`) and per-stream `lastSampleTimeNs`. Stale widgets
  display the last value plus a stale badge; they never interpolate or fabricate
  readings.
- Quality flags (`good`, `stale`, `estimated`, `bad`) are rendered as text/icons
  in addition to color; charts have accessible summaries and data tables.
- `prefers-reduced-motion` disables animated needle/transition effects; updates
  remain readable.

### 12.4 Bidirectional commands

- A widget/action emits `dashboard.command.request` with an allowlisted command
  name, target, args, and `idempotencyKey`; the owning pane validates and executes
  it. The Dashboard displays `pending` until a correlated result or state event
  arrives, then `confirmed` or `failed`.
- v1 commands: `edge.set_reporting_interval` (positive integer ms),
  `edge.set_input` (known virtual channel/value), `server.reconnect`.
- Destructive or external-effect commands require a confirmation step and are
  rate-limited (e.g., one in flight per target/command). The UI must not apply
  optimistic state to the Edge Device or Server slices.

---

## 13. End-to-end workflows

### 13.1 Open project and load

1. Shell restores the project document from IndexedDB (or a default RC lab).
2. Circuit pane validates the netlist and runs ERC; Simulation stays `idle`
   until an artifact is loaded.
3. Code Editor restores files; if an active artifact is cached by SHA-256, it
   offers to load it (no automatic run).
4. Server restores simulated endpoints (disconnected); Edge restores device
   identity and non-secret config.
5. Dashboard restores widget layout and shows `waiting` until telemetry flows.

### 13.2 Run a circuit + firmware

1. User selects/edits the netlist; Circuit emits `circuit.netlist.changed`.
2. User loads an artifact (`editor.artifact.load.request`); the Code Editor
   validates the target against the board chip, emits the board text (§7.4) and
   hands it to Simulation, which checks the artifact target against the board
   chip, builds a `labwired-wasm` session, and becomes `ready`.
3. User presses Run; worker steps bounded budgets; trace batches and serial
   output flow to Simulation/Edge.
4. User pauses, inspects a waveform cursor, steps one instruction, or resets.
5. Export CSV includes netlist revision, artifact hash, clock, and time range.

### 13.3 Touch input → telemetry → server → dashboard → command

1. Edge Device virtual input (finger switch closed) calls `simulation.set_input`
   on the touch-pad channel; the MCU firmware reacts in the engine.
2. Firmware telemetry is framed by the Edge serial/MQTT hook as a
   `wire-protocol` Telemetry frame with `(nodeId, recordId, temperature_centi_c)`.
3. Simulated Server broker receives it, dedupes on `(nodeId, recordId)`, marks
   telemetry `live`, and appends a payload inspector entry.
4. Dashboard widgets update from server streams; stale detection flips to
   `stale` after 5 s without readings.
5. User clicks "Set interval to 500 ms"; Dashboard emits a command; Server
   publishes `DesiredConfig`; Edge applies it, confirms `AppliedConfig`, and the
   Dashboard shows confirmed only after the applied event.

### 13.4 Reset and recovery

- Reset rebuilds the engine from the current board text + artifact; traces
  clear, `timeNs` returns to 0, and Edge/Server telemetry history resets only
  when the user explicitly resets the simulated network (a separate command).
- Core worker crash: shell shows a recoverable banner, preserves project state,
  respawns the worker, and restores the last snapshot if available; otherwise
  Simulation returns to `idle` with the error recorded.

---

## 14. Security, privacy, and safety

- **Untrusted content**: firmware source, logs, MQTT payloads, and imported
  project files are data. Render as text; never inject as HTML; no `eval`/`new
  Function`; no dynamic script URLs from payloads.
- **Sandboxing**: engine and build workers run without host filesystem access;
  network access is absent by default. WASM modules are loaded from same-origin
  pinned assets with SRI/hash verification where supported.
- **External endpoints**: default `simulated`; switching to `external` requires
  explicit confirmation, displays the destination, warns on plaintext/non-loopback,
  and resolves credentials only from a runtime vault/env reference. No secret is
  stored in project state, logs, events, or exported diagnostics.
- **Payload limits**: bounded event/payload/log/trace sizes; size checks happen
  before decode/parse; malformed frames are rejected with counters, not crashes.
- **Artifact limits**: max artifact size (e.g., 32 MiB) and build timeout/memory
  caps; artifact hash is computed and displayed; OTA signature verification is a
  separate future trust boundary and must not be implied by a hash alone.
- **CSP/headers**: static site deployment should allow only self-hosted scripts,
  WASM (`'wasm-unsafe-eval'` as required by the engine), and explicitly approved
  fonts/styles; no inline event handlers. External connect-src is blocked unless
  the user opts in.
- **Accessibility**: keyboard-operable panes and canvas alternatives (component
  list/net table), visible focus, ARIA labels for charts/gauges, status regions
  for live updates, color-independent severity, reduced-motion support.

---

## 15. Performance and resource budgets

| Area | Budget / behavior |
| --- | --- |
| UI frame | ≤ 16 ms main-thread work per frame; render batches coalesced; long lists virtualized |
| Engine budgets | Bounded cycles/ns per scheduler tick; configurable max cycles per budget; pause acknowledges at boundary |
| Trace memory | Bounded ring per channel (e.g., 1M samples total, configurable); display decimation; drop counters surfaced |
| Event/log buffers | Server payload log 200 entries × ≤ 64 KiB preview; device logs 500 entries; editor diagnostics 500 |
| Worker messages | Batch stream frames (e.g., ≥ 16 ms of samples or 4 KiB) to avoid per-sample postMessage overhead |
| Build worker | Timeout (e.g., 120 s) and memory cap; cancellation respawns worker; artifact max 32 MiB |
| Startup | Lazy-load engine and compiler WASM on first use; shell and circuit canvas render before engine download completes |
| No COOP/COEP requirement | Transferable buffers instead of SharedArrayBuffer in v1; optional future optimization |

---

## 16. Error handling and observability

- **Error taxonomy**: `E_VALIDATION` (bad input), `E_STATE` (wrong lifecycle
  state), `E_ENGINE` (simulator failure), `E_BUILD` (compiler failure),
  `E_NETWORK` (external endpoint), `E_LIMIT` (size/time quota),
  `E_UNSUPPORTED` (capability missing), `E_INTERNAL` (bug). Each has `code`,
  `message`, `retryable`, `details?`.
- **Recoverable vs fatal**: validation/state errors leave state unchanged;
  engine/build failures mark the relevant pane `failed` and keep the project
  document intact; worker crash is recoverable via respawn; storage quota
  errors surface with an export option.
- **Diagnostics bundle**: export JSON with app/contract versions, netlist hash,
  artifact hash, command/event journal tail (bounded, redacted), engine
  fidelity gaps, worker errors, and environment capabilities. Never includes
  secrets or raw external credentials.
- **Logging**: structured client-side ring with levels; no `console.log` of
  payloads/secrets; production logging is opt-in and local.

---

## 17. Testing and verification strategy

1. **Contract tests (this repo, no dependencies)**:
   `node --test src/playground/*.test.mjs` validates layout areas, netlist
   validation/ERC/canonicalization, store ownership, event envelope validation,
   simulation lifecycle and clock math, editor file tree/build handoff, edge
   config desired-vs-applied, server endpoint validation/topic semantics, and
   dashboard binding/command flow.
2. **Golden fixtures**: RC oscilloscope and capacitive touch netlists under
   `src/playground/fixtures/`; JS round-trip is byte-stable. On the Rust side
   `nixy-edge`'s `circuit-core` crate owns the Circuit Netlist 1.0 JSON
   projection contract (schema, canonical JSON, ERC) and its golden tests; it
   contains no solver and no LabWired adapter. The retired `sim-core` and
   `playground-wasm` crates no longer exist, and the prototype's simulation
   source of truth is LabWired board text (chip YAML + system manifest YAML).
   For the editable-circuit phase, emission goldens assert that
   `toBoardText()` output is byte-stable, parses as a LabWired system manifest
   and chip descriptor, and that its `netlist_text` parses as LabWired's SPICE
   subset (§7.4). The `capacitive-touch-lab` fixture declares a `current` probe
   on resistor R1, which §7.4 refuses: its golden is emitted from the fixture
   with that probe removed and the raw fixture asserts `E_UNSUPPORTED_NETLIST`.
3. **Engine adapter conformance**: when `labwired-wasm` is wired, run a browser
   test that loads the RC lab firmware with board text emitted from the
   equivalent netlist fixture, steps to a known timestamp, and compares probe
   samples against the native `labwired` `waveform.csv` at matching timestamps
   (no more than 1 µV difference, as in `nixy-edge`'s Circuit Lab parity rule).
4. **Wire protocol parity**: Rust `wire-protocol` golden packets vs the browser
   projection/encoder; verify version-1 rejects version-2 `Ack` frames and
   duplicate `(nodeId, recordId)` dedupe.
5. **Browser E2E**: load page, edit netlist, load artifact, run/pause/step/reset,
   inject touch input, observe telemetry in Server and Dashboard, issue config
   command, confirm applied state, verify stale transition after 5 s, export
   trace; run with keyboard-only and reduced-motion checks.
6. **Determinism replay**: run the same command/input journal twice from reset;
   traces and telemetry must be byte-identical. Wall-clock changes must not alter
   results.
7. **Cross-repo checks (not run by this static-site task)**:
   `nixy-edge` `cargo test -p circuit-core`, `cargo test -p wire-protocol`,
   `cargo xtask circuit-check`; `labwired` `cargo test -p labwired-wasm` (where
   available). Record exact commands/results in the implementing task's report.

---

## 18. Implementation roadmap and scaffold map

| Phase | Scope | Depends on |
| --- | --- | --- |
| **0. Contract scaffold (this task)** | This blueprint, `src/playground/` contracts, layout, store, bus, six pane interfaces, fixtures, contract tests | — |
| 1. Circuit + Simulation vertical slice | Render the circuit view from LabWired board text (as the shipped read-only three-panel page does); implement `LabwiredEngineAdapter` over `labwired-wasm`; load RC firmware; run/pause/step/reset; waveform view | Phase 0; LabWired board text (chip YAML + system manifest YAML) is the simulation source of truth; Circuit Netlist 1.0 is the JSON projection contract owned by `nixy-edge` `circuit-core` |
| 2. Code Editor | Virtual file tree/editor; diagnostics; build worker/toolchain or artifact import; load artifact handoff | Phase 0/1 |
| 3. Edge Device + Server | Virtual peripherals/serial hook; simulated MQTT broker/HTTP routes; desired/applied config; payload inspector | Phase 1; `wire-protocol` |
| 4. Dashboard | Widgets/bindings; telemetry stream; command triggers; stale/freshness; accessibility | Phase 3 |
| 5. Hardening | Persistence/migrations, diagnostics export, performance budgets, E2E/a11y, signed OTA boundary | Phases 1–4 |

Scaffold file map:

| Path | Role |
| --- | --- |
| `src/playground/contracts.mjs` | Schema versions, pane ids, netlist validation/ERC/canonicalization, layout grid |
| `src/playground/board-text.mjs` | Board-text emitter `toBoardText(netlist, options) -> {chipYaml, systemYaml}` (§7.4); replaces the retired `netlistToLabwiredManifest` |
| `src/playground/chips/stm32f401.json` | Pinned chip catalog: verbatim LabWired `configs/chips/stm32f401.yaml` text + pad metadata (`name`, `cpu_hz`, `io_voltage_v`, `gpio_output_ohms`, `analog_pins`) |
| `src/playground/hash.mjs` | Synchronous SHA-256 for canonical netlist hashes, build cache keys, artifact ids |
| `src/playground/events.mjs` | Envelope validation, typed event bus, correlation helpers |
| `src/playground/store.mjs` | Single-owner slices, transactions, subscriptions, snapshots |
| `src/playground/layout.mjs` | Desktop/medium/narrow layout contracts and validation |
| `src/playground/panes/*.mjs` | Six pane controllers implementing the interfaces in this document |
| `src/playground/adapters/labwired.mjs` | Engine adapter contract/assertion and mock adapter for tests |
| `src/playground/adapters/nixy-edge.mjs` | Wire-protocol projection/validation and endpoint rules |
| `src/playground/index.mjs` | `createPlayground()` wiring shell, store, bus, panes |
| `src/playground/fixtures/*.json` | Canonical RC and capacitive-touch netlists |
| `src/playground/playground.test.mjs` | Node contract tests (no external dependencies) |
| `src/playground/README.md` | Module map and test command |

The read-only three-panel slice is already wired at
[`/playground/`](../playground/index.html): one static page that loads a
`session.jsonl` fixture and derives the terminal, circuit (from the board text),
and simulation panels without the six-pane scaffold. The scaffold modules under
`src/playground/` remain the contract for later phases (editor, edge-device,
server, dashboard panes, and the real LabWired engine). The editable-circuit
session contract is implemented (§7.4, task `t_9de3a760`): the Circuit pane
emits board text with `toBoardText()`, `netlistToLabwiredManifest` is gone, and
the scaffold's Simulation pane and mock adapter take the
`board: {chipYaml, systemYaml}` session input.

---

## 19. Open decisions and risks

| Item | Status / trigger |
| --- | --- |
| UI framework (vanilla/React/Leptos) | Deferred; contracts are framework-neutral. Choose in Phase 1 before building the canvas. |
| Compiler toolchain in browser | Risk: WASM-hosted C/Rust toolchains are large and slow. Mitigation: ship artifact import first; add compiler worker when size/startup budgets are measured. |
| LabWired board text vs Circuit Netlist 1.0 | **Decided (task `t_a21f654e`).** LabWired (`third_party/labwired`) owns the board text (chip YAML + system manifest YAML, including inline `cosim_models[].config.netlist_text`) — the simulation source of truth and the engine session input. `nixy-edge` `circuit-core` owns the lossy Circuit Netlist 1.0 JSON projection (schema, canonical JSON, ERC). In the editable-circuit phase the Circuit pane emits board text from the edited netlist (§7.4); no netlist → manifest adapter exists and none is planned; board-text → netlist import stays unbuilt. |
| Netlist SPICE subset coverage | **Decided (task `t_a21f654e`).** `circuit-core` owns the Circuit Netlist 1.0 JSON projection (schema, canonical JSON, ERC) only — no solver, no adapter. LabWired's `adapter: analog` owns the inline `netlist_text` SPICE subset, which is the simulation source of truth. The emitter covers the six §7.3.3 kinds and fails with `E_UNSUPPORTED_NETLIST` for any construct it cannot express exactly (table in §7.4); board text with kinds outside §7.3.3 (inductors, mutual inductance, BJTs, JFETs, MOSFETs, dependent sources, op-amps) cannot be imported into Circuit Netlist 1.0 and needs a later `schema_version` bump. |
| Multi-node worlds | `WasmWorld` supports worlds; v1 panes target one MCU + one edge device. Schema has room for a future `nodes` extension (`schema_version` bump). |
| Board-text emitter reuse | Upstream LabWired's `@labwired/board-config` `compile()` is the reference canvas→board-text compiler, but `packages/` is not vendored in `third_party/labwired` or the Centameta LabWired fork. v1 implements the six-kind subset emitter in `centameta.com` (§7.4); revisit reuse if the subtree vendors `packages/`. |
| External MQTT/HTTP endpoints | Disabled by default; enabling requires opt-in and credential references. Zenoh external transport is out of scope for v1. |
| Trace storage size | Raw traces can grow; bounded ring + explicit export. Persistent trace replay is a future feature. |
| OTA trust boundary | Inspection only; signed artifact verification/rollback remains `nixy-edge` M4 work. Do not imply verification from a hash. |
| `nixy-edge` circuit-core field naming | `circuit-core` owns the Circuit Netlist 1.0 JSON projection contract (no solver, no adapter). Any divergence from §7.3 requires updating §7 and this repo's `contracts.mjs` together. |

---

## 20. Acceptance-criteria traceability

| Criterion | Where specified | Where verified in scaffold |
| --- | --- | --- |
| Blueprint: layout grid, state sync, inter-pane contracts | §3–§6, §13 | `layout.mjs`, `store.mjs`, `events.mjs`, tests |
| Editable-circuit session contract (board-text-driven) | §7.4, §8.2 | `board-text.mjs` (`toBoardText`), `chips/stm32f401.json`, `board: {chipYaml, systemYaml}` session input, emission goldens + `E_UNSUPPORTED_NETLIST` table in tests (task `t_9de3a760`) |
| Circuit pane: canvas, wiring, pin mapping, serialization | §7 | `contracts.mjs` netlist/ERC, `panes/circuit.mjs`, fixtures/tests |
| Simulation pane: labwired bridge, lifecycle, probing, clock | §8 | `adapters/labwired.mjs`, `panes/simulation.mjs`, tests |
| Code Editor pane: C/Rust editor, build/load, diagnostics, file tree | §9 | `panes/code-editor.mjs`, tests |
| Edge Device pane: virtual peripheral boundary, MQTT/serial, OTA/config, logs | §10 | `adapters/nixy-edge.mjs`, `panes/edge-device.mjs`, tests |
| Server pane: broker/backend, endpoints, payloads, connection controls | §11 | `panes/server.mjs`, tests |
| Dashboard pane: live widgets, streams, bidirectional commands | §12 | `panes/dashboard.mjs`, tests |
| Minimal scaffold under `src/playground/`, existing routes intact | §18, `src/playground/README.md` | `node --test`, static site check |
