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
//   --fail-on-broken        exit with code 1 when a link is broken
//   --out DIR               where to write report.json and report.md
//                           (default tools/page-check/out)
//
// Every check is free and runs locally against a static server on 127.0.0.1.

import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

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
    let body = await readFile(file);
    const type = TYPES[extname(file)] || 'application/octet-stream';
    const headers = { 'content-type': type, 'cache-control': 'max-age=600' };
    // GitHub Pages compresses text files and WebAssembly, so the local server does too.
    if (/text|javascript|json|xml|svg|wasm/.test(type) && /gzip/.test(req.headers['accept-encoding'] || '')) {
      body = gzipSync(body);
      headers['content-encoding'] = 'gzip';
    }
    res.writeHead(200, headers);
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
// Left out: navigation, header, footer, code, data tables, drawings and
// screen-reader-only text.
function extractProse() {
  // Data tables and code blocks are not prose, so they are left out. Inline
  // code inside a sentence counts as one short word, so an identifier such
  // as a file name does not count as a long word.
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'NAV', 'HEADER', 'FOOTER', 'PRE', 'SVG',
    'TEMPLATE', 'BUTTON', 'SELECT', 'TEXTAREA', 'KBD', 'SAMP', 'TABLE', 'OUTPUT']);
  const BLOCK = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'DT', 'DD', 'FIGCAPTION',
    'BLOCKQUOTE', 'CAPTION', 'SUMMARY', 'LABEL', 'LEGEND', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'MAIN',
    'OL', 'UL', 'DL', 'TR', 'BR', 'FIGURE']);
  const BREAK = '\u0001';
  const parts = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { parts.push(child.textContent.replace(/\s+/g, ' ')); continue; }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (SKIP.has(tag)) { parts.push(' '); continue; }
      if (child.matches('.visually-hidden, .sr-only, .skip, [aria-hidden="true"], [hidden]')) { parts.push(' '); continue; }
      if (tag === 'CODE') { parts.push(' this '); continue; }
      const block = BLOCK.has(tag);
      if (block) parts.push(BREAK);
      walk(child);
      if (block) parts.push(BREAK);
    }
  };
  walk(document.querySelector('main') || document.body);
  return parts.join('').split(BREAK)
    .map((l) => l.replace(/[→↗↓←↑]/g, '').replace(/\s+/g, ' ').trim())
    .filter((l) => /[A-Za-z]/.test(l))
    .map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`))
    .join(' ');
}

// ---------- contrast (runs in the page) ----------
// Step 1: list every visible text node with its colour, size and box.
function listTextItems() {
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const items = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('[aria-hidden="true"], .visually-hidden, .sr-only, script, style, noscript, title, desc')) continue;
    const ownText = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    if (!/[A-Za-z0-9]/.test(ownText) || !visible(el)) continue;
    const cs = getComputedStyle(el);
    const isSvg = el instanceof SVGElement;
    let fg = parse(isSvg ? cs.fill : cs.color);
    if (!fg) continue;
    let opacity = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    fg = { ...fg, a: fg.a * opacity };
    // Box of the text itself, not of the whole element.
    const range = document.createRange();
    const textNode = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    range.selectNodeContents(textNode);
    const box = range.getBoundingClientRect();
    let size = parseFloat(cs.fontSize);
    if (isSvg) {
      const m = el.getScreenCTM();
      if (m) size *= Math.hypot(m.a, m.b);
    }
    const weight = Number(cs.fontWeight) || 400;
    items.push({
      tag: el.tagName.toLowerCase(), text: ownText.slice(0, 60), fg,
      box: { x: box.left + scrollX, y: box.top + scrollY, w: box.width, h: box.height },
      size: Math.round(size * 10) / 10,
      large: size >= 24 || (size >= 18.66 && weight >= 700),
      long: !isSvg && ['P', 'LI', 'DD', 'TD', 'BLOCKQUOTE'].includes(el.tagName) && ownText.length >= 80,
    });
  }
  return items;
}

// Step 2 hides all text, so a screenshot shows only what is behind it.
const HIDE_TEXT = `*, *::before, *::after { color: transparent !important; -webkit-text-fill-color: transparent !important;
  text-shadow: none !important; text-decoration-color: transparent !important; caret-color: transparent !important; }
  svg text, svg tspan { fill: transparent !important; stroke: transparent !important; }`;

// Step 3 (in a blank page): sample the pixels behind each text box and keep
// the contrast that 90% of the box meets, so thin lines behind text don't
// dominate but a light patch does.
async function sampleContrast(png, items) {
  const img = new Image();
  img.src = `data:image/png;base64,${png}`;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width; canvas.height = img.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const lum = ({ r, g, b }) => {
    const ch = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  return items.map((it) => {
    const x0 = Math.max(0, Math.floor(it.box.x)); const y0 = Math.max(0, Math.floor(it.box.y));
    const w = Math.min(canvas.width - x0, Math.ceil(it.box.w)); const h = Math.min(canvas.height - y0, Math.ceil(it.box.h));
    if (w < 1 || h < 1) return null;
    const data = ctx.getImageData(x0, y0, w, h).data;
    const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 600)));
    const ratios = [];
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        const bg = { r: data[i], g: data[i + 1], b: data[i + 2] };
        const a = it.fg.a;
        const fg = { r: it.fg.r * a + bg.r * (1 - a), g: it.fg.g * a + bg.g * (1 - a), b: it.fg.b * a + bg.b * (1 - a) };
        const [hi, lo] = [lum(fg), lum(bg)].sort((p, q) => q - p);
        ratios.push((hi + 0.05) / (lo + 0.05));
      }
    }
    ratios.sort((p, q) => p - q);
    return Math.round(ratios[Math.floor(ratios.length * 0.1)] * 100) / 100;
  });
}

async function measureContrast(path, scheme) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1366, height: 900, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([
      { name: 'prefers-color-scheme', value: scheme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ]);
    await page.goto(BASE + path, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    const items = await page.evaluate(listTextItems);
    await page.addStyleTag({ content: HIDE_TEXT });
    await new Promise((r) => setTimeout(r, 200));
    const png = await page.screenshot({ fullPage: true, encoding: 'base64', captureBeyondViewport: true });
    const blank = await browser.newPage();
    const ratios = await blank.evaluate(sampleContrast, png, items.map(({ fg, box }) => ({ fg, box })));
    await blank.close();
    return items.map((it, i) => ({ tag: it.tag, text: it.text, size: it.size, large: it.large, long: it.long, ratio: ratios[i] }))
      .filter((it) => it.ratio !== null);
  } finally {
    await page.close();
  }
}

function measureLayout() {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const sample = 'the quick brown fox jumps over the lazy dog ';
  const out = [];
  // Prose blocks only: data tables and code are left out, like the reading score.
  // Blocks that hold other blocks, and monospace text such as terminal output,
  // are skipped too.
  for (const el of document.querySelectorAll('main p, main li, main blockquote')) {
    if (el.closest('table, pre, nav, [aria-hidden="true"]')) continue;
    if (el.querySelector('p, div, h1, h2, h3, h4, h5, h6, ul, ol, dl, pre, table, svg')) continue;
    if (/mono|courier|consolas/i.test(getComputedStyle(el).fontFamily.split(',')[0])) continue;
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
    out.push({ size, lineHeight: Math.round(lh * 100) / 100, chars: Math.round((r.width - pad) / charWidth), text: text.slice(0, 50) });
  }
  if (!out.length) return null;
  return {
    blocks: out.length,
    minFontPx: Math.min(...out.map((o) => o.size)),
    minLineHeight: Math.min(...out.map((o) => o.lineHeight)),
    maxCharsPerLine: Math.max(...out.map((o) => o.chars)),
    smallest: out.reduce((m, o) => (o.size < m.size ? o : m)).text,
    tightest: out.reduce((m, o) => (o.lineHeight < m.lineHeight ? o : m)).text,
    widest: out.reduce((m, o) => (o.chars > m.chars ? o : m)).text,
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
      lcpElement: audits['largest-contentful-paint-element']?.details?.items?.[0]?.items?.[0]?.node?.selector
        ?? audits['largest-contentful-paint-element']?.details?.items?.[0]?.node?.selector ?? null,
      shifts: (audits['layout-shifts']?.details?.items ?? []).slice(0, 3).map((i) => i.node?.selector).filter(Boolean),
      failed: Object.values(audits)
        .filter((a) => a.score !== null && a.score < 0.9 && ['binary', 'numeric', 'metricSavings'].includes(a.scoreDisplayMode))
        .map((a) => a.id),
    });
  }
  const pick = (k) => median(results.map((x) => x[k]));
  return { performance: pick('performance'), accessibility: pick('accessibility'), bestPractices: pick('bestPractices'),
    seo: pick('seo'), lcpMs: pick('lcpMs'), cls: pick('cls'), tbtMs: pick('tbtMs'), failed: results[0].failed,
    lcpElement: results[0].lcpElement, shifts: results[0].shifts };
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
    // LinkedIn, Instagram, Reddit and X turn automated checks away, so they are skipped.
    // Links to a reader's own machine (such as a local dev server in a guide)
    // can't be checked from here, so they are skipped too.
    linksToSkip: flag('external')
      ? ['mailto:', 'tel:', 'linkedin\\.com', 'instagram\\.com', 'reddit\\.com', '^https://x\\.com/', `^https?://(localhost|127\\.0\\.0\\.1)(?!:${server.address().port})`]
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
      row.contrast[s] = summarizeContrast(await measureContrast(p.path, s));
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
      rules: axe.violations.map((v) => `${v.id} (${v.impact}, ${v.nodes.length}: ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join('; ')})`),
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
lines.push('', '## Lighthouse details (pages below 100)', '');
for (const [path, r] of Object.entries(report.pages)) {
  if (!r.lighthouse) continue;
  for (const d of ['mobile', 'desktop']) {
    const x = r.lighthouse[d];
    if (['performance', 'accessibility', 'bestPractices', 'seo'].every((k) => x[k] === 100)) continue;
    lines.push(`- ${path} (${d === 'mobile' ? 'phone' : d}): audits below 0.9: ${x.failed.join(', ') || 'none'}; LCP element: ${x.lcpElement ?? '–'}; layout shifts: ${x.shifts.join(', ') || 'none'}`);
  }
}
lines.push('', `## Misses (${misses.length})`, '', ...(misses.length ? misses.map((m) => `- ${m}`) : ['None.']));
report.misses = misses;

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
await writeFile(join(outDir, 'report.md'), `${lines.join('\n')}\n`);
process.stdout.write(`${lines.join('\n')}\n`);
if (flag('strict') && misses.length) process.exit(1);
if (flag('fail-on-broken') && links?.length) {
  for (const l of links) console.error(`broken link: ${l.url} (${l.status}) on ${l.from}`);
  process.exit(1);
}
