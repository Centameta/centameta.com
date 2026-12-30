# Page check

One command scores every page of centameta.com:

```sh
tools/page-check/check.sh
```

It needs Node 22 or newer. The first run installs the pinned tools listed in
`package.json` into `tools/page-check/node_modules`. These are dev-only tools:
the served site still has no build step and no runtime dependencies.

The report is written to `tools/page-check/out/report.md` and `report.json`.
The **Page check** GitHub workflow runs the same command on every push and
shows the report on the run's summary page.

| Check | Tool | Target |
|---|---|---|
| Flesch reading ease | built in (`syllable` counts syllables) | 80 or higher |
| Flesch-Kincaid grade | built in | 8 or lower |
| Gunning Fog | built in | reported only |
| Performance, Accessibility, Best Practices, SEO | Lighthouse 13, phone and desktop | 90 or higher each |
| Core Web Vitals (lab): LCP, CLS, TBT | Lighthouse | LCP ≤ 2.5 s, CLS ≤ 0.1, TBT ≤ 200 ms |
| Colour contrast | built in, every visible text node, worst case over gradients | 4.5:1 normal text, 3:1 large text, aim 7:1 on long text |
| Accessibility rules (WCAG 2.2 AA) | axe-core | 0 violations |
| Text size, line spacing, line length | built in | ≥ 16 px, line height ≥ 1.5, ≤ 80 characters per line |
| HTML validity | html-validate (standard preset) | 0 errors |
| Broken links | linkinator | 0 broken |

Targets live in `targets.json`; the page list lives in `pages.json` (add new
pages there). Pages marked `technical` are engineering guides and posts:
needed technical terms can keep their reading score below target, and the
report shows the best score reached.

Useful options:

```sh
tools/page-check/check.sh --pages /,/product/       # some pages only
tools/page-check/check.sh --skip lighthouse          # faster
tools/page-check/check.sh --runs 3                   # median of 3 Lighthouse runs
tools/page-check/check.sh --external                 # also check links to other sites
tools/page-check/check.sh --strict                   # exit 1 when a target is missed
tools/page-check/check.sh --fail-on-broken           # exit 1 when a link is broken
```
