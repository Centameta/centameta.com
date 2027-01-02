# Deploying Centameta

This is a static site. You can serve it from the repository root with any static host.

## GitHub Pages
1. Push to `main`.
2. In the repo settings, set **Source** to `main` and folder `/ (root)`.
3. Add a `CNAME` file containing `centameta.com` if using a custom domain.
4. Verify `https://centameta.com` loads within a few minutes.

## Manual
From the repository root, run `python3 -m http.server 8000 --bind 127.0.0.1`
and open <http://127.0.0.1:8000/>.

## How the site is organized

The menu has three entries and a button. Each page has one job.

| Menu | Pages |
| --- | --- |
| Products | [`/products/`](./products/index.html) compares them. [`/products/device-creator/`](./products/device-creator/index.html) with its [recorded run](./preview/index.html). [`/products/diagnostic-engine/`](./products/diagnostic-engine/index.html) with its [demo](./demo/index.html) |
| Docs | [Quick start](./dev/index.html), [Agent guide](./agent/index.html) with the [full Markdown guide](./agent.txt), and an [example session](./playground/index.html) |
| Blog | [`/blogs/`](./blogs/index.html) |
| Contact | [`/contact/`](./contact/index.html): what we can help with, and how to reach us |

`/product/` was the engine's first address. It forwards to the new one; keep it.
[`/llms.txt`](./llms.txt) lists agent resources.

To add a product: make its page under `products/`, add a card to
`products/index.html` and the homepage, and add it to
`tools/site-shell/header.html` and `footer.html`. Then run
`python3 tools/site-shell/sync.py`.

## Look and shared parts

- [`brand-theme.css`](./brand-theme.css) holds every color and font, as light and
  dark pairs. The site follows the reader's device.
- [`style.css`](./style.css) holds the layout and the parts that pages share.
- [`site.js`](./site.js) closes the Products menu. Pages work without it.
- The header and footer live in [`tools/site-shell/`](./tools/site-shell/).
  Edit them there, then run `python3 tools/site-shell/sync.py`, which writes them
  into every page. `--check` only tells you if a page differs.

Keep `.nojekyll` so GitHub Pages serves the files as-is, including the Markdown
front matter in `agent.txt`.

The [recorded run](./preview/) is also served as static files. To refresh its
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

The WebAssembly file still builds its own header, intro and footer.
`preview/index.html` keeps only its main part and uses the site's own header and
footer. When you rebuild it, you can take those parts out of `src/preview/src/ui.rs`.

The [Diagnostic demo](./demo/) is static files too: `demo/index.html`,
`demo/demo.css` and `demo/data/results.json`. The JSON wraps the verbatim
output of the diagnostic engine, which is in a private repository,
for its three sample fixtures as `centameta.diagnostic.demo/1`; regenerate it by
running the engine on each fixture and
re-wrapping the three result documents. The page loads only that local file —
no backend, API keys or LLM calls.

## Notes
- To add a blog post:
  1. Copy the newest post in `blogs/` to `blogs/YYYY/MM/DD_slug.html` and change
     its tags and text. Posts have no styles of their own; `style.css` covers them.
     Posts from before January 2, 2027 in old branches carry a `<style>` block: drop it.
  2. Add it at the top of the list in `blogs/index.html`.
  3. Add the same block at the top of "Latest from the blog" in `index.html`
     (with `h3`, not `h2`) and remove the oldest, so that three stay.
  4. Add it to `blogs/feed.xml`, `sitemap.xml` and `tools/page-check/pages.json`.
  5. Run `python3 tools/site-shell/sync.py`.
- Give each new page its own link preview tags. The 1200 by 630 pictures in
  `images/og/` come from the `og-card.svg` template in the brand repository;
  for a new blog post, `tools/og-card/make_og_card.py` draws a matching card
  from `tools/og-card/template.png`.
- `sitemap.xml` and `blogs/feed.xml` should be kept in sync with new content.
