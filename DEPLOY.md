# Deploying Centameta

This is a static site. You can serve it from the repository root with any static host.

## GitHub Pages
1. Push to `main`.
2. In the repo settings, set **Source** to `main` and folder `/ (root)`.
3. Add a `CNAME` file containing `centameta.com` if using a custom domain.
4. Verify `https://centameta.com` loads within a few minutes.

## Netlify
- Connect the repo and set **Publish directory** to `/`.
- Add the custom domain `centameta.com` in Site settings.

## Vercel
- Import the repo and set the framework preset to **Other**.
- Set **Output Directory** to `/`.

## Manual
From the repository root, run `python3 -m http.server 8000 --bind 127.0.0.1`
and open <http://127.0.0.1:8000/>.

The Device Creator [homepage](./index.html) is served at `/`.
The [Agent view](./agent/index.html) includes a static workflow guide and links
to the [full Markdown guide](./agent.txt). The [Dev view](./dev/index.html)
provides shell quickstarts, and [`/llms.txt`](./llms.txt) lists agent resources.
Keep `.nojekyll` so GitHub Pages serves the files as-is, including the Markdown
front matter in `agent.txt`.

The [Live Preview](./preview/) is also served as static files. To refresh its
Leptos assets, use Rust 1.98.1 with the `wasm32-unknown-unknown` target and
`wasm-bindgen-cli` 0.2.130. From the repository root:

```sh
cargo +1.98.1 test --manifest-path src/preview/Cargo.toml --locked
cargo +1.98.1 build --manifest-path src/preview/Cargo.toml --locked \
  --target wasm32-unknown-unknown --release
wasm-bindgen --target web --no-typescript --out-dir preview/assets \
  src/preview/target/wasm32-unknown-unknown/release/centameta_preview.wasm
```

Publish the generated JavaScript and WASM together. This does not add a build
step to the rest of the site. `preview/demo.json` is copied from
`nixy-edge/examples/live-preview/demo.json`; the browser never contacts that
repository or a live device. ESP32-C3 UART and the separate STM32 RC waveform
are recorded LabWired outputs. MQTT telemetry is simulated.
Replace `preview/demo.json` to publish a different fixture and command log
without rebuilding WASM. The preview loads it once before playback.
With the static server running, judge the release using Node 22+, Chromium,
and the native waveform CSV printed by `nixy-edge`'s `cargo xtask circuit-check`:

```sh
node src/preview/check-browser.mjs /path/to/chromium http://127.0.0.1:8000/preview/ \
  /path/to/native-run/waveform.csv
```

Device Creator, Live Preview, and the Architectural Blueprint share their brand
tokens in [`brand-theme.css`](./brand-theme.css). Live Preview also uses the
shared header and footer styles in [`style.css`](./style.css); its replay
layout stays in [`preview/preview.css`](./preview/preview.css).

The [Diagnostic demo](./demo/) is static files too: `demo/index.html`,
`demo/demo.css` and `demo/data/results.json`. The JSON wraps the verbatim
output of the diagnostic engine (`agent_tracker/services/diagnostic-engine`)
for its three sample fixtures as `centameta.diagnostic.demo/1`; regenerate it by
running `python3 services/diagnostic-engine/diagnose.py` on each fixture and
re-wrapping the three result documents. The page loads only that local file —
no backend, API keys or LLM calls.

The [Product page](./product/) explains the Core Diagnostic Engine
architecture in `product/index.html` and `product/product.css`: deterministic
rule table plus robust z-score baseline, unified ingestion schema, and the
optional Hybrid LLM summary layer labelled future/optional. It is plain static
HTML/CSS with no scripts, links to the [demo](./demo/) and the public
[engine docs](https://github.com/Centameta/agent_tracker/tree/main/services/diagnostic-engine),
and shares `brand-theme.css` and `style.css` with the rest of the site.

## Notes
- Blog posts live under `blogs/YYYY/MM/DD_slug.html`.
- Update `blogs/index.html` when adding posts.
- `sitemap.xml` and `blogs/feed.xml` should be kept in sync with new content.
