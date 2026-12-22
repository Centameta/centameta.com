// Layout grid contracts (§4): desktop 12-col workbench, medium 6-col grid,
// narrow single-column tabbed workspace. Validation is machine-checkable so a
// CSS template drift fails the contract tests.

import { PANE_IDS } from "./contracts.mjs";

export const PANE_TITLES = Object.freeze({
  circuit: "Circuit",
  simulation: "Simulation",
  "code-editor": "Code Editor",
  "edge-device": "Edge Device",
  server: "Server",
  dashboard: "Dashboard",
});

/** CSS grid area shorthands used in the blueprint's templates (§4.1–§4.2). */
export const AREA_ALIASES = Object.freeze({
  code: "code-editor",
  edge: "edge-device",
});

export function normalizeAreaName(name) {
  return AREA_ALIASES[name] ?? name;
}

/** Visual DOM order for keyboard/screen-reader flow (§4.4). */
export const DOM_ORDER = Object.freeze([
  "circuit",
  "code-editor",
  "edge-device",
  "server",
  "simulation",
  "dashboard",
]);

/** Narrow tab order (§4.3). */
export const TAB_ORDER = Object.freeze([
  "circuit",
  "simulation",
  "code-editor",
  "edge-device",
  "server",
  "dashboard",
]);

export const PANE_META = Object.freeze({
  circuit: { title: "Circuit", minWidthRem: 36, minHeightRem: 24, collapsedBadge: "ERC" },
  simulation: { title: "Simulation", minWidthRem: 32, minHeightRem: 14, collapsedBadge: "state" },
  "code-editor": { title: "Code Editor", minWidthRem: 28, minHeightRem: 12, collapsedBadge: "build" },
  "edge-device": { title: "Edge Device", minWidthRem: 18, minHeightRem: 12, collapsedBadge: "link" },
  server: { title: "Server", minWidthRem: 18, minHeightRem: 12, collapsedBadge: "link" },
  dashboard: { title: "Dashboard", minWidthRem: 22, minHeightRem: 14, collapsedBadge: "freshness" },
});

export const LAYOUTS = Object.freeze({
  desktop: {
    id: "desktop",
    minWidth: 1280,
    columns: 12,
    rows: 3,
    areas: [
      "circuit circuit circuit circuit circuit circuit code code code code code code",
      "circuit circuit circuit circuit circuit circuit edge edge edge server server server",
      "simulation simulation simulation simulation simulation simulation simulation dashboard dashboard dashboard dashboard dashboard",
    ],
    templateColumns: "repeat(12, minmax(0, 1fr))",
    templateRows: "minmax(17rem, 1.15fr) minmax(12rem, 0.85fr) minmax(15rem, 1fr)",
    expectedSpans: {
      circuit: { columns: 6, rows: 2 },
      simulation: { columns: 7, rows: 1 },
      "code-editor": { columns: 6, rows: 1 },
      "edge-device": { columns: 3, rows: 1 },
      server: { columns: 3, rows: 1 },
      dashboard: { columns: 5, rows: 1 },
    },
  },
  medium: {
    id: "medium",
    minWidth: 768,
    maxWidth: 1279,
    columns: 6,
    rows: 4,
    areas: [
      "circuit circuit circuit circuit circuit circuit",
      "code code code edge edge edge",
      "server server server server server server",
      "simulation simulation simulation dashboard dashboard dashboard",
    ],
    templateColumns: "repeat(6, minmax(0, 1fr))",
    templateRows: "repeat(4, auto)",
    expectedSpans: {
      circuit: { columns: 6, rows: 1 },
      "code-editor": { columns: 3, rows: 1 },
      "edge-device": { columns: 3, rows: 1 },
      server: { columns: 6, rows: 1 },
      simulation: { columns: 3, rows: 1 },
      dashboard: { columns: 3, rows: 1 },
    },
  },
  narrow: {
    id: "narrow",
    maxWidth: 767,
    columns: 1,
    rows: 1,
    tabbed: true,
    tabOrder: TAB_ORDER,
    keepsPanesMounted: true,
    hashPattern: "#pane=<pane-id>",
    ariaRoles: { tablist: "tablist", tab: "tab", panel: "tabpanel" },
  },
});

/** Map a viewport width to a layout id (§4.1–§4.3). */
export function resolveLayout(viewportWidth) {
  if (!Number.isFinite(viewportWidth) || viewportWidth < 0) {
    throw new TypeError("viewportWidth must be a non-negative number");
  }
  if (viewportWidth >= LAYOUTS.desktop.minWidth) return "desktop";
  if (viewportWidth >= LAYOUTS.medium.minWidth) return "medium";
  return "narrow";
}

/** Expand a grid template into per-pane cell lists. */
export function parseGridAreas(areas) {
  const cellsByPane = {};
  areas.forEach((row, y) => {
    const cells = row.trim().split(/\s+/);
    cells.forEach((name, x) => {
      const pane = normalizeAreaName(name);
      if (!cellsByPane[pane]) cellsByPane[pane] = [];
      cellsByPane[pane].push({ x, y });
    });
  });
  return cellsByPane;
}

function spanOf(cells) {
  const xs = cells.map((c) => c.x);
  const ys = cells.map((c) => c.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const columns = maxX - minX + 1;
  const rows = maxY - minY + 1;
  const rectangular = cells.length === columns * rows;
  return { columns, rows, rectangular, minX, maxX, minY, maxY };
}

/** Per-pane spans for a grid layout. */
export function paneSpans(layoutId) {
  const layout = LAYOUTS[layoutId];
  if (!layout) throw new Error(`unknown layout "${layoutId}"`);
  if (layout.tabbed) return null;
  const cellsByPane = parseGridAreas(layout.areas);
  const out = {};
  for (const [pane, cells] of Object.entries(cellsByPane)) {
    const span = spanOf(cells);
    out[pane] = { columns: span.columns, rows: span.rows };
  }
  return out;
}

/** Validate every layout template against the §4 contract. */
export function validateLayouts() {
  const errors = [];
  for (const layout of Object.values(LAYOUTS)) {
    if (layout.tabbed) {
      if (!Array.isArray(layout.tabOrder) || layout.tabOrder.length !== PANE_IDS.length) {
        errors.push({ layout: layout.id, message: "tabbed layout must list all six panes" });
        continue;
      }
      for (const pane of PANE_IDS) {
        if (!layout.tabOrder.includes(pane)) errors.push({ layout: layout.id, message: `tab order missing ${pane}` });
      }
      if (layout.tabOrder.join(",") !== TAB_ORDER.join(",")) {
        errors.push({ layout: layout.id, message: "tab order must be Circuit, Simulation, Code Editor, Edge Device, Server, Dashboard" });
      }
      continue;
    }
    if (!Array.isArray(layout.areas) || layout.areas.length !== layout.rows) {
      errors.push({ layout: layout.id, message: `expected ${layout.rows} grid rows` });
      continue;
    }
    layout.areas.forEach((row, y) => {
      const cells = row.trim().split(/\s+/);
      if (cells.length !== layout.columns) {
        errors.push({ layout: layout.id, message: `row ${y} has ${cells.length} columns, expected ${layout.columns}` });
      }
      cells.forEach((name, x) => {
        if (!PANE_IDS.includes(normalizeAreaName(name))) {
          errors.push({ layout: layout.id, message: `cell (${x},${y}) has unknown pane "${name}"` });
        }
      });
    });
    const cellsByPane = parseGridAreas(layout.areas);
    const panes = Object.keys(cellsByPane);
    for (const pane of PANE_IDS) {
      if (!panes.includes(pane)) errors.push({ layout: layout.id, message: `pane "${pane}" is missing` });
    }
    for (const pane of panes) {
      const span = spanOf(cellsByPane[pane]);
      if (!span.rectangular) {
        errors.push({ layout: layout.id, message: `pane "${pane}" does not occupy a rectangle` });
      }
      const expected = layout.expectedSpans[pane];
      if (expected && (span.columns !== expected.columns || span.rows !== expected.rows)) {
        errors.push({
          layout: layout.id,
          message: `pane "${pane}" spans ${span.columns}x${span.rows}, expected ${expected.columns}x${expected.rows}`,
        });
      }
    }
    const expectedPanes = Object.keys(layout.expectedSpans);
    for (const pane of expectedPanes) {
      if (!panes.includes(pane)) errors.push({ layout: layout.id, message: `expected pane "${pane}" missing from spans` });
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Generate the CSS grid-template-areas string for a non-tabbed layout. */
export function gridTemplateAreas(layoutId) {
  const layout = LAYOUTS[layoutId];
  if (!layout || layout.tabbed) return null;
  return layout.areas.map((row) => `"${row}"`).join("\n");
}

export function isPaneId(value) {
  return typeof value === "string" && PANE_IDS.includes(value);
}
