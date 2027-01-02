# Changelog

All notable changes to centameta.com are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- 2027-01-01 — Blog post: "nixy-edge v0.2.0: the first tagged release" ([`blogs/2027/01/01_nixy-edge-v0-2-0.html`](./blogs/2027/01/01_nixy-edge-v0-2-0.html)).
- 2027-01-01 — Dev-only link preview card tool ([`tools/og-card/make_og_card.py`](./tools/og-card/README.md)): draws a 1200 by 630 card for a new post from the shared template and the site's Sora font.
- 2027-01-02 — Shared header, Products menu and footer: [`menu.css`](./menu.css), [`site.js`](./site.js) and the dev-only [`tools/site-shell/sync.py`](./tools/site-shell/sync.py), which writes them into every page. `tools/page-check/check.sh` fails when a page lacks them.

### Changed

- 2027-01-02 — One menu on every page: the Human, Dev and Agent tabs on their own, and apart from them Products (Device Creator with its Live Preview, Core Diagnostic Engine with its demo), Blog and Contact. The homepage keeps its look, drawing and moving signal, with shorter text, two product cards and larger type. It holds the Human view only; the terminal and agent parts are on the Dev and Agent pages. All addresses stay the same.
- 2027-01-02 — The engine page puts the output right after the rules, and folds the input format and the planned summary layer. Blog posts share [`blogs/post.css`](./blogs/post.css) in place of a style block in each post.
- 2027-01-02 — The footer on every page lists all of Centameta's channels again, grouped as before: Community (Discord, Reddit, LinkedIn), Media & updates (YouTube, Instagram, X / Twitter) and Open source (GitHub, Hugging Face, Engineering blog).
- 2027-01-02 — The homepage drawing has its CAN bus back, with two nodes and their moving packets, because most vehicles and industrial machines use CAN. A line under it says that the open source code uses a serial link today.

### Fixed

- 2027-01-02 — The homepage has its original ball and bars game back ([`game.js`](./game.js)), with the logic, speeds, sizes and colours it had until 2026-12-17: each bar slides to catch the ball, and the place where it lands changes the ball's angle. The top bar sits in the header under the logo, the bottom bar in the footer. Each hit plays the device-to-dashboard drawing again. It replaces the CSS animation.

## [0.2.0] - 2026-12-30

### Added

- 2026-12-28 — One-command page checks in [`tools/page-check/`](./tools/page-check/README.md) (`tools/page-check/check.sh`): readability (Flesch, Flesch-Kincaid, Gunning Fog), Lighthouse on phone and desktop, pixel-based colour contrast, axe-core WCAG 2.2 AA, text size and line length, html-validate and linkinator. Dev-only tools, not served dependencies. The **Page check** workflow runs it on every push and writes the report to the run summary.
- 2026-12-27 — Product page at [`product/`](./product/index.html) (`https://centameta.com/product/`): explains the Core Diagnostic Engine architecture (deterministic threshold/window rules plus a data-driven robust z-score baseline, no LLM in the raw-data path), the unified ingestion schema for CSV/JSON telemetry, logs and traces, and the optional Hybrid LLM summary layer labelled future/optional (not in v1 or the demo). Links to the read-only demo and the public engine docs; homepage nav link and sitemap entry.
- 2026-12-27 — Read-only diagnostic engine demo at [`demo/`](./demo/index.html) (`https://centameta.com/demo/`): three sample-dataset buttons (Vehicle OBD-II/CAN, Industrial sensor, Server error log) render the engine's verbatim results from [`demo/data/results.json`](./demo/data/results.json) (`centameta.diagnostic.demo/1`) — dataset summary, fault-state table and robust z-score anomaly table. One local file fetch, no backend, API keys, LLM calls or analytics; homepage nav link and sitemap entry.
- 2026-12-23 — Board-text emitter in the playground scaffold (`src/playground/board-text.mjs`): `toBoardText(netlist, options) -> {chipYaml, systemYaml}` emits LabWired chip YAML (verbatim from the pinned `src/playground/chips/stm32f401.json` catalog) and the system manifest YAML with `board_io`, co-sim route maps (`inputs`/`outputs`/`sources`), the inline `netlist_text` SPICE subset and `probes` (§7.4), with `E_UNSUPPORTED_NETLIST` for the constructs it cannot express exactly. The Simulation pane, Code Editor handoff and mock engine adapter now take `board: {chipYaml, systemYaml}` instead of a netlist; `netlistToLabwiredManifest` is removed. Emission goldens (rc-oscilloscope-lab, capacitive-touch-lab) and a native LabWired CLI parse check are recorded in the blueprint. `node --test src/playground/playground.test.mjs`: pass 30, fail 0.
- 2026-12-23 — Read-only three-panel playground page at [`playground/index.html`](./playground/index.html) loading the vendored `session.jsonl` fixture ([`src/playground/fixtures/rc-oscilloscope-lab.session.jsonl`](./src/playground/fixtures/rc-oscilloscope-lab.session.jsonl)): terminal transcript, circuit view (chip YAML, `board_io`, `external_devices`, inline SPICE components/nets), and a simulation panel that opens on the first `run` record with trace channels and fidelity gaps. Pure derivation in `src/playground/session.mjs`, text-only DOM rendering in `src/playground/session-render.mjs`; no buttons, no inputs, one asset fetch, no post-load network requests.
- 2026-12-22 — Blog post: "CAN bus arbitration: why the lowest ID wins" ([`blogs/2026/12/22_can-bus-arbitration.html`](./blogs/2026/12/22_can-bus-arbitration.html)).
- Playground multi-pane architecture blueprint ([`docs/PLAYGROUND_ARCHITECTURE.md`](./docs/PLAYGROUND_ARCHITECTURE.md)) defining the layout grid, single-owner state model, and inter-pane message/event contracts for the Circuit, Simulation, Code Editor, Edge Device, Server, and Dashboard panes, aligned with `labwired` and `nixy-edge`.
- Dependency-free contract scaffold under [`src/playground/`](./src/playground/README.md): netlist validation/ERC/canonicalization, envelope-validating bus, single-owner store, layout contracts, six pane controllers, engine/edge adapters, golden fixtures, and `node --test` contract tests. Existing static routes are untouched.

### Changed

- 2026-12-30 — Product and demo pages say that the engine is decision support, not a safety system, and that version 1 gives no confidence level. The dev and agent guides, and `agent.txt`, cover the one-container start, `cargo xtask slice --clean` and the MCP server. `llms.txt` and the sitemap list every page. `/playground/` is now called "Recorded agent session".
- 2026-12-30 — `AGENTS.md`, `README.md`, `DEPLOY.md` and the playground documents match the site as it is, and no longer name internal projects or folders. The page check also runs every Monday and fails when a link is broken.
- 2026-12-30 — Homepage: the main button now opens our own Live Preview, and the LabWired Playground is labelled as another developer's product on every page that links to it. The services text no longer says "the work we often do" or "code for real products". The four drawings now show what `nixy-edge` runs today (Circuit Lab RC filter, STM32F103 with a BME280, UART to the gateway, Zenoh to the fleet server, and the four fault types) and say that it is a simulation. The blog section shows the newest post.
- 2026-12-30 — Fleet blueprint post: a note at the top says that it is a plan and what exists today, "Your platform runs on" is gone, and the post has one title everywhere. Chart.js is pinned to 4.6.4 with an integrity hash.
- 2026-12-30 — Every page has a 1200 by 630 link preview picture ([`images/og/`](./images/og/), made from the template in the brand repository). Fonts are served from [`fonts/`](./fonts/) instead of Google Fonts, with size-matched fallbacks so text does not jump. The moving red signal on the homepage no longer counts as a layout shift. The same menu and footer are on every page, and the blog list works without JavaScript.
- 2026-12-28 — Product and demo pages no longer link to the diagnostic engine's repository, which is going private. The product page now explains how to read a result file, and the demo links to the product page.
- 2026-12-28 — Plainer copy on the homepage, product, demo, agent and dev guides, blog index and all six posts (shorter sentences, technical terms explained; no facts changed). Body text raised to 16px and prose lines kept near 80 characters; blog index dates and the blueprint header label lightened for contrast; blog posts gained a `main` landmark and real table headers; the fleet blueprint post now uses a static Tailwind stylesheet instead of the Play CDN, valid button markup and keyboard-focusable code panels; Playground and the Nix post no longer shift while loading; Live Preview preloads its WebAssembly.
- 2026-12-24 — Repositioned the homepage and README around embedded systems, firmware, edge telemetry, and custom analytics software; pruned the footer and README channels to GitHub, LinkedIn, and the engineering blog; added a "Work with us" engagement section linking to `info@centameta.com` and an `Organization` JSON-LD block (`foundingDate` `2025-07`).
- 2026-12-23 — Decided the editable-circuit engine-session contract in the playground blueprint ([`docs/PLAYGROUND_ARCHITECTURE.md`](./docs/PLAYGROUND_ARCHITECTURE.md) §7.4, §8.2, §6.3, §8.3, §13): the session is **board-text-driven** — the Circuit pane emits LabWired chip YAML + system manifest YAML (including the inline `netlist_text` SPICE subset) from the edited Circuit Netlist 1.0 document, and `LabwiredEngineAdapter.createSession` / `simulation.load.request` take `board: {chipYaml, systemYaml}` instead of `netlist`/`systemManifest`. Specifies the emission contract (chip catalog, `board_io`, co-sim routes, SPICE subset, `E_UNSUPPORTED_NETLIST` failure table), retires `netlistToLabwiredManifest`, and defers the scaffold/test changes to a follow-up card. Docs only — no behaviour change.
- 2026-12-23 — Aligned the playground blueprint ([`docs/PLAYGROUND_ARCHITECTURE.md`](./docs/PLAYGROUND_ARCHITECTURE.md) §1.3, §7.1–§7.4, §17–§19) and the `src/playground/` comments (`README.md`, `contracts.mjs`) with the `nixy-edge` crate-fate decision: LabWired board text (chip YAML + system manifest YAML, including inline `cosim_models[].config.netlist_text`) is the simulation source of truth; `nixy-edge` `circuit-core` owns only the Circuit Netlist 1.0 JSON projection (schema, canonical JSON, ERC) with no solver; the netlist-to-LabWired-manifest adapter is marked not implemented and deferred; `sim-core` and `playground-wasm` no longer exist. Docs/comments only — no behaviour change.

### Fixed

- 2026-12-30 — Rust examples in the error handling and struct posts compile, and the Nix post shows how to pin a version.

### Removed

- 2026-12-30 — Unused files: `logo_basic_old.png`, `mainpagev2/` and `.DS_Store`.

## [0.1.0] - 2026-12-20

### Added

- Playground button in the landing-page hero and resource nav linking to the Rust/WASM circuit simulator at <https://app.labwired.com/playground>, with an outlined secondary CTA and screen-reader new-tab hints ([#3](https://github.com/Centameta/centameta.com/pull/3)).
- Roadmap row linking the Unified Rust-First Fleet & AI architecture blueprint ([#2](https://github.com/Centameta/centameta.com/pull/2)).
- Site baseline: landing page, dev page, blog, SEO files, and README ([#1](https://github.com/Centameta/centameta.com/pull/1)).

[Unreleased]: https://github.com/Centameta/centameta.com/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Centameta/centameta.com/releases/tag/v0.2.0
[0.1.0]: https://github.com/Centameta/centameta.com/releases/tag/v0.1.0
