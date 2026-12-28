#!/usr/bin/env node
// Page checks for centameta.com: readability, Lighthouse, contrast,
// automated accessibility, text layout, HTML validity and broken links.
//
// Run from the repository root:   tools/page-check/check.sh
// Or directly:                     node tools/page-check/check.mjs [options]
//
// Options
//   --pages /,/product/     only these page paths (default: every page in pages.json)
//   --skip lighthouse,links  leave out checks (readability, lighthouse, contrast,
//                            axe, layout, html, links)
//   --runs 3                Lighthouse runs per page and device; the median is kept
//   --external              also check links to other sites (needs the internet)
//   --strict                exit with code 1 when any target is missed
//   --out DIR               where to write report.json and report.md
//                           (default tools/page-check/out)
//
// Every check is free and runs locally against a static server on 127.0.0.1.

import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import puppeteer from 'puppeteer';
import lighthouse from 'lighthouse';
import desktopConfig from 'lighthouse/core/config/desktop-config.js';
import { AxePuppeteer } from '@axe-core/puppeteer';
import { HtmlValidate } from 'html-validate';
import { LinkChecker } from 'linkinator';
import { syllable } from 'syllable';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const TARGETS = JSON.parse(await readFile(join(HERE, 'targets.json'), 'utf8'));
const PAGES = JSON.parse(await readFile(join(HERE, 'pages.json'), 'utf8')).pages;

// ---------- options ----------
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const flag = (name) => argv.includes(`--${name}`);
const onlyPages = opt('pages', null)?.split(',');
const skip = new Set((opt('skip', '') || '').split(',').filter(Boolean));
const runs = Number(opt('runs', '1'));
const outDir = resolve(opt('out', join(HERE, 'out')));
const pages = PAGES.filter((p) => !onlyPages || onlyPages.includes(p.path));

// ---------- static server ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
  '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.jsonl': 'application/x-ndjson', '.woff2': 'font/woff2',
};
const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT)) throw new Error('outside root');
    if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'max-age=600' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---------- browser ----------
const browser = await puppeteer.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0'],
});
const debugPort = Number(new URL(browser.wsEndpoint()).port);

// ---------- readability ----------
function scoreText(text) {
  const sentences = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => /[A-Za-z]/.test(s));
  const words = text.match(/[A-Za-z0-9][A-Za-z0-9'’.\-]*/g)?.map((w) => w.replace(/[.\-]+$/, '')) ?? [];
  const wordCount = words.length;
  if (!wordCount) return null;
  const sentCount = Math.max(1, sentences.length);
  let syllables = 0;
  let complex = 0;
  for (const w of words) {
    const s = /^[0-9]/.test(w) ? 1 : Math.max(1, syllable(w));
    syllables += s;
    // Gunning Fog "complex" words: 3+ syllables, not names, not hyphenated
    // compounds, not made long only by -es, -ed or -ing.
    if (s >= 3 && !/^[A-Z]/.test(w) && !w.includes('-')) {
      const stem = w.replace(/(es|ed|ing)$/i, '');
      if (syllable(stem) >= 3) complex += 1;
    }
  }
  const wps = wordCount / sentCount;
  const spw = syllables / wordCount;
  const round = (n) => Math.round(n * 10) / 10;
  return {
    words: wordCount,
    sentences: sentCount,
    words_per_sentence: round(wps),
    flesch_reading_ease: round(206.835 - 1.015 * wps - 84.6 * spw),
    flesch_kincaid_grade: round(0.39 * wps + 11.8 * spw - 15.59),
    gunning_fog: round(0.4 * (wps + 100 * (complex / wordCount))),
  };
}

// Runs in the page: the prose a reader reads, one line per block.
function extractProse() {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'NAV', 'HEADER', 'FOOTER', 'PRE', 'CODE', 'SVG',
    'TEMPLATE', 'BUTTON', 'SELECT', 'TEXTAREA', 'KBD', 'SAMP']);
  const BLOCK = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'DT', 'DD', 'FIGCAPTION',
    'BLOCKQUOTE', 'CAPTION', 'SUMMARY', 'LABEL', 'LEGEND', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'MAIN',
    'OL', 'UL', 'DL', 'TABLE', 'TR', 'BR', 'FIGURE']);
  const parts = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { parts.push(child.textContent); continue; }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (SKIP.has(tag)) { parts.push(' '); continue; }
      if (child.matches('.visually-hidden, .sr-only, .skip, [aria-hidden="true"], [hidden]')) { parts.push(' '); continue; }
      const block = BLOCK.has(tag);
      if (block) parts.push('\n');
      walk(child);
      if (block) parts.push('\n');
    }
  };
  walk(document.querySelector('main') || document.body);
  return parts.join('').split('\n')
    .map((l) => l.replace(/[→↗↓←↑]/g, '').replace(/\s+/g, ' ').trim())
    .filter((l) => /[A-Za-z]/.test(l))
    .map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`))
    .join(' ');
}

// ---------- contrast and text layout (runs in the page) ----------
function measureTextColors() {
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const over = (top, under) => {
    const a = top.a + under.a * (1 - top.a);
    if (!a) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (k) => (top[k] * top.a + under[k] * under.a * (1 - top.a)) / a;
    return { r: mix('r'), g: mix('g'), b: mix('b'), a };
  };
  const lum = ({ r, g, b }) => {
    const ch = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  // Split "a(...), b(...)" into layers at top-level commas.
  const layers = (bgImage) => {
    const out = []; let depth = 0; let cur = '';
    for (const ch of bgImage) {
      if (ch === '(') depth += 1;
      if (ch === ')') depth -= 1;
      if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out.map((l) => l.trim());
  };
  const stopsOf = (layer) => (layer.match(/rgba?\([^)]+\)/g) || []).map(parse).filter(Boolean);
  // Every background the text could sit on: from the page up to the text,
  // paint each background colour, then each image layer bottom first. A
  // gradient layer could put any of its colour stops behind the text, so
  // each stop is a candidate and the report keeps the worst one.
  const backgrounds = (el) => {
    const chain = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) chain.push(n);
    let candidates = [{ r: 255, g: 255, b: 255, a: 1 }];
    let image = false;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const cs = getComputedStyle(chain[i]);
      const col = parse(cs.backgroundColor);
      if (col && col.a > 0) candidates = candidates.map((c) => over(col, c));
      const bgImg = cs.backgroundImage;
      if (bgImg && bgImg !== 'none') {
        for (const layer of layers(bgImg).reverse()) {
          if (/url\(/.test(layer)) { image = true; continue; }
          const stops = stopsOf(layer);
          if (stops.length) candidates = candidates.flatMap((c) => stops.map((s) => over(s, c)));
        }
      }
      if (candidates.length > 64) {
        // keep the lightest and darkest few; the worst ratio comes from an extreme
        candidates.sort((a, b) => lum(a) - lum(b));
        candidates = [...candidates.slice(0, 16), ...candidates.slice(-16)];
      }
    }
    return { candidates, image };
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const items = [];
  const all = document.body.querySelectorAll('*');
  for (const el of all) {
    if (el.closest('[aria-hidden="true"], .visually-hidden, .sr-only, script, style, noscript, title, desc')) continue;
    const ownText = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    if (!/[A-Za-z0-9]/.test(ownText) || !visible(el)) continue;
    const cs = getComputedStyle(el);
    const isSvg = el instanceof SVGElement;
    let fg = parse(isSvg ? cs.fill : cs.color);
    if (!fg) continue;
    const { candidates, image } = backgrounds(el);
    let opacity = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    fg = { ...fg, a: fg.a * opacity };
    const worst = Math.min(...candidates.map((bg) => ratio(over(fg, bg), bg)));
    let size = parseFloat(cs.fontSize);
    if (isSvg) {
      const m = el.getScreenCTM();
      if (m) size *= Math.hypot(m.a, m.b);
    }
    const weight = Number(cs.fontWeight) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    const long = !isSvg && ['P', 'LI', 'DD', 'TD', 'BLOCKQUOTE'].includes(el.tagName) && ownText.length >= 80;
    items.push({ tag: el.tagName.toLowerCase(), text: ownText.slice(0, 60), ratio: Math.round(worst * 100) / 100, size: Math.round(size * 10) / 10, large, long, image });
  }
  return items;
}

function measureLayout() {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const sample = 'the quick brown fox jumps over the lazy dog ';
  const out = [];
  for (const el of document.querySelectorAll('main p, main li, main dd, main td, main blockquote')) {
    const text = el.textContent.trim();
    if (text.length < 60) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1) continue;
    const cs = getComputedStyle(el);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const charWidth = ctx.measureText(sample).width / sample.length;
    const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const size = parseFloat(cs.fontSize);
    const lh = cs.lineHeight === 'normal' ? 1.2 : parseFloat(cs.lineHeight) / size;
    out.push({ size, lineHeight: Math.round(lh * 100) / 100, chars: Math.round((r.width - pad) / charWidth) });
  }
  if (!out.length) return null;
  return {
    blocks: out.length,
    minFontPx: Math.min(...out.map((o) => o.size)),
    minLineHeight: Math.min(...out.map((o) => o.lineHeight)),
    maxCharsPerLine: Math.max(...out.map((o) => o.chars)),
  };
}

async function withPage(path, viewport, scheme, fn) {
  const page = await browser.newPage();
  try {
    await page.setViewport(viewport);
    await page.emulateMediaFeatures([
      { name: 'prefers-color-scheme', value: scheme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ]);
    await page.goto(BASE + path, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    return await fn(page);
  } finally {
    await page.close();
  }
}

async function hasDarkAndLight(path) {
  const color = (scheme) => withPage(path, { width: 1366, height: 900 }, scheme,
    (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor + getComputedStyle(document.body).color));
  return (await color('light')) !== (await color('dark'));
}

function summarizeContrast(items) {
  const normal = items.filter((i) => !i.large);
  const large = items.filter((i) => i.large);
  const long = items.filter((i) => i.long);
  const min = (list) => (list.length ? Math.min(...list.map((i) => i.ratio)) : null);
  return {
    textItems: items.length,
    minNormal: min(normal),
    minLarge: min(large),
    minLongText: min(long),
    normalBelow: normal.filter((i) => i.ratio < TARGETS.contrast.normal).length,
    largeBelow: large.filter((i) => i.ratio < TARGETS.contrast.large).length,
    longBelowAim: long.filter((i) => i.ratio < TARGETS.contrast.longTextAim).length,
    overImage: items.filter((i) => i.image).length,
    worst: [...items].sort((a, b) => a.ratio - b.ratio).slice(0, 5),
  };
}

// ---------- Lighthouse ----------
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
async function runLighthouse(path, device) {
  const results = [];
  for (let i = 0; i < runs; i += 1) {
    const r = await lighthouse(BASE + path, {
      port: debugPort, output: 'json', logLevel: 'error',
      onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
    }, device === 'desktop' ? desktopConfig : undefined);
    const { categories, audits } = r.lhr;
    results.push({
      performance: Math.round(categories.performance.score * 100),
      accessibility: Math.round(categories.accessibility.score * 100),
      bestPractices: Math.round(categories['best-practices'].score * 100),
      seo: Math.round(categories.seo.score * 100),
      lcpMs: Math.round(audits['largest-contentful-paint'].numericValue),
      cls: Math.round(audits['cumulative-layout-shift'].numericValue * 1000) / 1000,
      tbtMs: Math.round(audits['total-blocking-time'].numericValue),
      failed: Object.values(audits)
        .filter((a) => a.score !== null && a.score < 0.9 && ['binary', 'numeric', 'metricSavings'].includes(a.scoreDisplayMode))
        .map((a) => a.id),
    });
  }
  const pick = (k) => median(results.map((x) => x[k]));
  return { performance: pick('performance'), accessibility: pick('accessibility'), bestPractices: pick('bestPractices'),
    seo: pick('seo'), lcpMs: pick('lcpMs'), cls: pick('cls'), tbtMs: pick('tbtMs'), failed: results[0].failed };
}

// ---------- main ----------
const htmlvalidate = new HtmlValidate({ extends: ['html-validate:standard'] });
const report = { generated: new Date().toISOString(), base: 'local static server', targets: TARGETS, pages: {} };

let links = null;
if (!skip.has('links')) {
  const checker = new LinkChecker();
  const broken = [];
  await checker.check({
    path: `${BASE}/`, recurse: true, concurrency: 8, timeout: 15000,
    // LinkedIn answers automated checks with status 999, so it is skipped.
    linksToSkip: flag('external')
      ? ['mailto:', 'tel:', 'linkedin\\.com']
      : [`^(?!${BASE.replace(/[.]/g, '\\.')})`, 'mailto:', 'tel:'],
  }).then((r) => {
    for (const l of r.links) if (l.state === 'BROKEN') broken.push({ url: l.url, from: l.parent, status: l.status });
  });
  links = broken;
}

for (const p of pages) {
  process.stderr.write(`checking ${p.path}\n`);
  const row = { kind: p.kind };
  const desktop = { width: 1366, height: 900 };
  const phone = { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

  if (!skip.has('readability')) {
    row.readability = scoreText(await withPage(p.path, desktop, 'dark', (page) => page.evaluate(extractProse)));
  }
  if (!skip.has('contrast')) {
    const schemes = (await hasDarkAndLight(p.path)) ? ['light', 'dark'] : ['dark'];
    row.contrast = {};
    for (const s of schemes) {
      row.contrast[s] = summarizeContrast(await withPage(p.path, desktop, s, (page) => page.evaluate(measureTextColors)));
    }
  }
  if (!skip.has('layout')) {
    row.layout = {
      desktop: await withPage(p.path, desktop, 'dark', (page) => page.evaluate(measureLayout)),
      phone: await withPage(p.path, phone, 'dark', (page) => page.evaluate(measureLayout)),
    };
  }
  if (!skip.has('axe')) {
    const axe = await withPage(p.path, desktop, 'dark', (page) => new AxePuppeteer(page)
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze());
    row.axe = {
      violations: axe.violations.length,
      nodes: axe.violations.reduce((n, v) => n + v.nodes.length, 0),
      rules: axe.violations.map((v) => `${v.id} (${v.impact}, ${v.nodes.length})`),
      needsReview: axe.incomplete.length,
    };
  }
  if (!skip.has('html')) {
    const res = await htmlvalidate.validateString(await readFile(join(ROOT, p.file), 'utf8'), p.file);
    const msgs = res.results.flatMap((r) => r.messages);
    row.html = { errors: res.errorCount, warnings: res.warningCount, rules: [...new Set(msgs.map((m) => m.ruleId))] };
  }
  if (links) {
    const url = BASE + p.path;
    row.brokenLinks = links.filter((l) => l.from === url || l.from === url.replace(/\/$/, '/index.html')).map((l) => `${l.url.replace(BASE, '')} (${l.status})`);
  }
  if (!skip.has('lighthouse')) {
    row.lighthouse = { mobile: await runLighthouse(p.path, 'mobile'), desktop: await runLighthouse(p.path, 'desktop') };
  }
  report.pages[p.path] = row;
}

await browser.close();
server.close();

// ---------- verdicts and markdown ----------
const T = TARGETS;
const misses = [];
const ok = (cond, page, what) => { if (cond === false) misses.push(`${page}: ${what}`); return cond === false ? ' ✗' : ''; };
const lines = [];
lines.push('# Page check report', '', `Generated ${report.generated} against a local static server.`, '');
lines.push(`Targets: Flesch ≥ ${T.readability.fleschMin}, grade ≤ ${T.readability.gradeMax}, Lighthouse ≥ ${T.lighthouse.min} in each category on phone and desktop, contrast ≥ ${T.contrast.normal}:1 normal text and ≥ ${T.contrast.large}:1 large text (aim ${T.contrast.longTextAim}:1 on long text), 0 axe violations, 0 HTML errors, 0 broken links. ✗ marks a miss.`, '');
lines.push('| Page | Flesch | Grade | Fog | Phone P/A/BP/SEO | Desktop P/A/BP/SEO | Min contrast normal / large | axe | HTML errors | Broken links |');
lines.push('|---|---|---|---|---|---|---|---|---|---|');
for (const [path, r] of Object.entries(report.pages)) {
  const rd = r.readability;
  const read = rd ? `${rd.flesch_reading_ease}${ok(rd.flesch_reading_ease >= T.readability.fleschMin, path, `Flesch ${rd.flesch_reading_ease}`)} | ${rd.flesch_kincaid_grade}${ok(rd.flesch_kincaid_grade <= T.readability.gradeMax, path, `grade ${rd.flesch_kincaid_grade}`)} | ${rd.gunning_fog}` : '– | – | –';
  const lh = (d, name) => {
    if (!r.lighthouse) return '–';
    const x = r.lighthouse[d];
    return ['performance', 'accessibility', 'bestPractices', 'seo']
      .map((k) => `${x[k]}${ok(x[k] >= T.lighthouse.min, path, `${name} ${k} ${x[k]}`)}`).join(' / ');
  };
  const con = r.contrast ? Object.entries(r.contrast).map(([s, c]) =>
    `${Object.keys(r.contrast).length > 1 ? `${s}: ` : ''}${c.minNormal ?? '–'}${ok(c.normalBelow === 0, path, `${c.normalBelow} normal text items below ${T.contrast.normal}:1 (${s})`)} / ${c.minLarge ?? '–'}${ok(c.largeBelow === 0, path, `${c.largeBelow} large text items below ${T.contrast.large}:1 (${s})`)}`).join('; ') : '–';
  const axe = r.axe ? `${r.axe.violations}${ok(r.axe.violations === 0, path, `axe: ${r.axe.rules.join(', ')}`)}` : '–';
  const html = r.html ? `${r.html.errors}${ok(r.html.errors === 0, path, `HTML: ${r.html.rules.join(', ')}`)}` : '–';
  const bl = r.brokenLinks ? `${r.brokenLinks.length}${ok(r.brokenLinks.length === 0, path, `broken links: ${r.brokenLinks.join(', ')}`)}` : '–';
  lines.push(`| ${path} | ${read} | ${lh('mobile', 'phone')} | ${lh('desktop', 'desktop')} | ${con} | ${axe} | ${html} | ${bl} |`);
}
lines.push('', '## Text layout (long text blocks)', '', '| Page | Phone min font px / line height / max chars | Desktop min font px / line height / max chars |', '|---|---|---|');
for (const [path, r] of Object.entries(report.pages)) {
  if (!r.layout) continue;
  const f = (l, dev) => (l ? `${l.minFontPx}${ok(l.minFontPx >= T.layout.minFontPx, path, `${dev} text ${l.minFontPx}px`)} / ${l.minLineHeight}${ok(l.minLineHeight >= T.layout.minLineHeight, path, `${dev} line height ${l.minLineHeight}`)} / ${l.maxCharsPerLine}${ok(l.maxCharsPerLine <= T.layout.maxCharsPerLine, path, `${dev} ${l.maxCharsPerLine} chars per line`)}` : '–');
  lines.push(`| ${path} | ${f(r.layout.phone, 'phone')} | ${f(r.layout.desktop, 'desktop')} |`);
}
lines.push('', '## Core Web Vitals (lab, phone)', '', '| Page | LCP ms | CLS | TBT ms |', '|---|---|---|---|');
for (const [path, r] of Object.entries(report.pages)) {
  if (!r.lighthouse) continue;
  const m = r.lighthouse.mobile;
  lines.push(`| ${path} | ${m.lcpMs}${ok(m.lcpMs <= T.webVitals.lcpMs, path, `LCP ${m.lcpMs} ms`)} | ${m.cls}${ok(m.cls <= T.webVitals.cls, path, `CLS ${m.cls}`)} | ${m.tbtMs}${ok(m.tbtMs <= T.webVitals.tbtMs, path, `TBT ${m.tbtMs} ms`)} |`);
}
lines.push('', `## Misses (${misses.length})`, '', ...(misses.length ? misses.map((m) => `- ${m}`) : ['None.']));
report.misses = misses;

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
await writeFile(join(outDir, 'report.md'), `${lines.join('\n')}\n`);
process.stdout.write(`${lines.join('\n')}\n`);
if (flag('strict') && misses.length) process.exit(1);
