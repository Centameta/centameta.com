# AGENTS.md

## What this repo is

The centameta.com static website: landing page, Device Creator agent/dev
guides, engineering blog, and SEO files, served by GitHub Pages on the
`centameta.com` domain. There is no build step, no package manager, and no
runtime dependencies — HTML/CSS/JS and plain ESM files are served as-is. See
`README.md` and `DEPLOY.md`.

## Setup, build, run

Nothing to install or build. Preview locally from the repository root:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8000/`. Deploying is pushing to `main` (GitHub
Pages serves the repository root; `DEPLOY.md` also lists Netlify/Vercel).

## Tests and linters

- `node --test src/playground/playground.test.mjs` — contract tests for the
  dependency-free playground scaffold (documented in
  `src/playground/README.md`).
- `tools/page-check/check.sh` — scores every page for readability,
  Lighthouse (phone and desktop), colour contrast, axe accessibility, text
  layout, HTML validity and broken links (see `tools/page-check/README.md`).
  The **Page check** workflow (`.github/workflows/page-check.yml`) runs it on
  every push. Its pinned npm tools live only in `tools/page-check/` and are
  dev-only; the served site has no `package.json` or runtime dependencies.
  Add every new page to `tools/page-check/pages.json`.
- Apart from these, no lint or build command is defined. Do not invent one.

## Code style and conventions

- Plain static HTML/CSS/ESM; `src/playground/*.mjs` must stay dependency-free
  and use no Node builtins so the same files run in a browser and under
  `node --test`.
- Blog posts live under `blogs/YYYY/MM/DD_slug.html`; when adding one, update
  `blogs/index.html`, `blogs/feed.xml`, and `sitemap.xml` (`DEPLOY.md`).
- `docs/PLAYGROUND_ARCHITECTURE.md` is the contract source: netlist schema,
  message catalog, or pane slice changes must update the blueprint and
  `src/playground/` together; `nixy-edge`'s `circuit-core` crate is
  authoritative for the Rust side of the Circuit Netlist 1.0 JSON projection
  (schema, canonical JSON, ERC — no solver, no LabWired adapter). LabWired board
  text (chip YAML + system manifest YAML) is the simulation source of truth.
- `CHANGELOG.md` follows Keep a Changelog + SemVer; `VERSION` is the version
  source.

## Key files and folders

- `index.html` — landing page; `style.css`, `brand-theme.css` — shared tokens
- `agent/` and `agent.txt` — agent guide (HTML + Markdown); `dev/` — developer
  quickstart; `llms.txt` — agent resource index
- `blogs/` — posts, `blogs/index.html`, `blogs/feed.xml`
- `docs/PLAYGROUND_ARCHITECTURE.md` — playground architecture blueprint
- `src/playground/` — dependency-free contract scaffold and its tests
- `favicon/`, `CNAME`, `.nojekyll`, `robots.txt`, `sitemap.xml`

## Do not touch

- `.nojekyll` — must stay so GitHub Pages serves files as-is (including the
  Markdown front matter in `agent.txt`).
- `CNAME` — sets the `centameta.com` custom domain.
- Do not add a build step, bundler, or npm dependencies to the static site
  (the dev-only tools in `tools/page-check/` are not served dependencies).
- Do not edit playground contract behavior without updating
  `docs/PLAYGROUND_ARCHITECTURE.md` and coordinating with `nixy-edge`.

## Engineering standards

Follow the Centameta engineering standards and agent best practices in the
Hermes reference folder (Google Drive `Hermes/reference/`):
`engineering-standards.md` and `agent-best-practices.md`.
