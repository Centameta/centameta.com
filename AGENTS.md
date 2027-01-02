# AGENTS.md

## What this repo is

The centameta.com static website: homepage, product pages and demos, guides,
engineering blog, and SEO files, served by GitHub Pages on the
`centameta.com` domain. There is no build step, no package manager, and no
runtime dependencies — HTML/CSS/JS and plain ESM files are served as-is. See
`README.md` and `DEPLOY.md`.

## Setup, build, run

Nothing to install or build. Preview locally from the repository root:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8000/`. Deploying is pushing to `main` (GitHub
Pages serves the repository root).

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
  `blogs/index.html`, the three newest posts on the homepage, `blogs/feed.xml`,
  and `sitemap.xml`. `DEPLOY.md` has the steps. Posts carry no styles of their own.
- The six-pane playground in `docs/PLAYGROUND_ARCHITECTURE.md` and
  `src/playground/` is superseded and kept for reference. Do not extend it.
  Only the recorded session page at `/playground/` still uses that code. The
  Live Preview (`preview/`, source in `src/preview/`) replaced it.
- Only claim what a public repository or page can show. Say when something is
  a simulation, a plan or a made-up sample. `nixy-edge` has no hardware
  results yet.
- LabWired is another developer's product. Credit it wherever a page links to
  it, and never present it as ours.
- Every page has the same menu and footer. Edit them only in
  `tools/site-shell/` and run `python3 tools/site-shell/sync.py`. Run it after
  adding a page too.
- Every page uses `fonts/fonts.css`, `brand-theme.css` and `style.css`, and has
  its own link preview tags with a 1200 by 630 picture from `images/og/`.
- Keep pages easy to follow: one job per page, at most five menu entries, one
  main button per section, short sentences, no labels in capitals, no text under
  16px. Put a product's demo in that product's tabs, not in the menu. Put deep
  detail under "Technical details", not in the way.
- Colors come from the pairs in `brand-theme.css`. Check light and dark.
- `CHANGELOG.md` follows Keep a Changelog + SemVer; `VERSION` is the version
  source. See "Versions" below.

## Versions

Every push to `main` is live at once, so a version here is a marked state of the
site to compare with or go back to, not a delivery.

- A change that a visitor or an agent reading the site would notice adds an entry
  under `[Unreleased]` in `CHANGELOG.md`, in the same pull request.
- A blog post is content. Its entry starts with `Blog post:` (after the date, if
  there is one), other pure text edits start with `Content:`. They never make a
  release due.
- A release is due 7 days after the last one if `[Unreleased]` holds any other
  change, and at once for a security fix. At most one ordinary release a week.
- Next number while at 0.x, without the content entries: a patch if every entry is
  `Fixed` or `Security` and none is `**Breaking:**`, a minor otherwise. Start an entry with `**Breaking:**` when a published
  address, `agent.txt` or an event format changes in a way that breaks links or
  readers. 1.0.0 is the owner's decision.
- To release: a pull request `chore(release): vX.Y.Z` with the new `VERSION`, the
  dated changelog section and its links at the bottom of the file, then the
  annotated tag `vX.Y.Z` on the merged commit on `main`, pushed to GitHub. Never move or reuse a tag. No GitHub release is needed.

## Key files and folders

- `index.html` — homepage; `style.css`, `brand-theme.css`, `site.js` — shared look
- `products/` — all products, and one page for each; `contact/` — work with us
- `agent/` and `agent.txt` — agent guide (HTML + Markdown); `dev/` — developer
  quickstart; `llms.txt` — agent resource index
- `blogs/` — posts, `blogs/index.html`, `blogs/feed.xml`
- `demo/` — the Core Diagnostic Engine's read-only demo; `product/` — forwards
  from the engine's first address, keep it
- `preview/` and `src/preview/` — Device Creator's recorded run (Leptos,
  WebAssembly) and source
- `playground/`, `src/playground/`, `docs/PLAYGROUND_ARCHITECTURE.md` —
  recorded session page and the superseded playground code and design
- `tools/site-shell/` — the shared header and footer, and the script that writes them
- `fonts/`, `images/og/` — brand fonts and link preview pictures
- `favicon/`, `CNAME`, `.nojekyll`, `robots.txt`, `sitemap.xml`

## Do not touch

- `.nojekyll` — must stay so GitHub Pages serves files as-is (including the
  Markdown front matter in `agent.txt`).
- `CNAME` — sets the `centameta.com` custom domain.
- Do not add a build step, bundler, or npm dependencies to the static site
  (the dev-only tools in `tools/page-check/` are not served dependencies).

## Engineering standards

Follow the current Centameta engineering standards. They are kept in a private
repository, so this public file does not list where. Keep internal project
names, folder paths and task numbers out of this repository, because all of it
is served on the website.
