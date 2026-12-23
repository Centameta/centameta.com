// Code Editor Pane controller (§9): virtual firmware project, diagnostics,
// deterministic build worker contract, artifact handoff to Simulation.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "../contracts.mjs";
import { sha256Hex } from "../hash.mjs";
import { toBoardText } from "../board-text.mjs";

export const EDITOR_SLICE = Object.freeze({
  files: [],
  openFile: null,
  buffers: {},
  diagnostics: [],
  buildStatus: "idle",
  lastBuild: null,
  lastArtifact: null,
});

export const EDITOR_LIMITS = Object.freeze({
  maxFiles: 512,
  maxPathLength: 256,
  maxTotalBytes: 4 * 1024 * 1024,
  maxDiagnostics: 500,
});

export const TOOLCHAIN = Object.freeze({ id: "wasm-mock-cc", version: "0.1.0" });
export const TARGET_ARCHES = Object.freeze(["arm", "riscv", "xtensa", "avr"]);
export const ARTIFACT_KINDS = Object.freeze(["elf", "bin", "hex"]);

const LANGUAGE_BY_EXT = Object.freeze({
  c: "c",
  h: "c",
  rs: "rust",
  ld: "ld",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  json: "json",
  elf: "binary",
  bin: "binary",
  hex: "binary",
  txt: "text",
});

const PATH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const encoder = new TextEncoder();

export function languageForPath(path) {
  const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "";
  return LANGUAGE_BY_EXT[ext] ?? "text";
}

export function validateVirtualPath(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "path must be a non-empty string");
  }
  if (path.length > EDITOR_LIMITS.maxPathLength) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.LIMIT, `path exceeds ${EDITOR_LIMITS.maxPathLength} chars`);
  }
  if (path.startsWith("/") || path.includes("\\") || !PATH_PATTERN.test(path)) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `invalid virtual path "${path}"`);
  }
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `path "${path}" must not contain empty, "." or ".." segments`);
  }
  return path;
}

function byteLength(text) {
  return encoder.encode(text).length;
}

/** Lightweight brace/paren/bracket balance check used as scaffold syntax diagnostics. */
export function computeSyntaxDiagnostics(path, content, language) {
  if (!["c", "rust", "ld"].includes(language)) return [];
  const stack = [];
  const pairs = { "}": "{", ")": "(", "]": "[" };
  let line = 1;
  let column = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let quote = "";
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    column += 1;
    if (ch === "\n") {
      line += 1;
      column = 0;
      inLineComment = false;
      if (inString && quote === "'") inString = false;
      continue;
    }
    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        column += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        i += 1;
        column += 1;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      column += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      column += 1;
      continue;
    }
    if (ch === '"' || (ch === "'" && language !== "rust")) {
      inString = true;
      quote = ch;
      continue;
    }
    if ("({[".includes(ch)) {
      stack.push({ ch, line, column });
    } else if ("})]".includes(ch)) {
      const open = stack.pop();
      if (!open || open.ch !== pairs[ch]) {
        return [
          {
            severity: "error",
            file: path,
            line,
            column,
            endLine: line,
            endColumn: column,
            code: "E_SYNTAX",
            message: `unmatched "${ch}"`,
            source: "scaffold-parser",
          },
        ];
      }
    }
  }
  if (stack.length > 0) {
    const open = stack[stack.length - 1];
    return [
      {
        severity: "error",
        file: path,
        line: open.line,
        column: open.column,
        endLine: open.line,
        endColumn: open.column,
        code: "E_SYNTAX",
        message: `unclosed "${open.ch}"`,
        source: "scaffold-parser",
      },
    ];
  }
  return [];
}

export function createCodeEditorPane({ store, bus, initialFiles = [] }) {
  const artifacts = new Map(); // sha256 -> Uint8Array
  const buildCache = new Map(); // cacheKey -> {artifact, diagnostics, stdout, stderr}

  function seed() {
    for (const file of initialFiles) {
      saveInternal({ path: file.path, content: file.content, baseRevision: null, quiet: true });
    }
  }

  function assertCapacity(nextPath, nextContent, existingPath = null) {
    const editor = store.read("editor");
    const fileCount = editor.files.filter((f) => f.path !== existingPath && f.path !== nextPath).length + 1;
    if (fileCount > EDITOR_LIMITS.maxFiles) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.LIMIT, `project exceeds ${EDITOR_LIMITS.maxFiles} files`);
    }
    let total = byteLength(nextContent);
    for (const file of editor.files) {
      if (file.path === existingPath || file.path === nextPath) continue;
      total += byteLength(editor.buffers[file.path] ?? "");
    }
    if (total > EDITOR_LIMITS.maxTotalBytes) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.LIMIT, "project exceeds 4 MiB of source");
    }
  }

  function syntaxFor(path, content) {
    return computeSyntaxDiagnostics(path, content, languageForPath(path));
  }

  function saveInternal({ path, content, baseRevision, quiet = false }) {
    validateVirtualPath(path);
    if (typeof content !== "string") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "content must be a string");
    }
    const editor = store.read("editor");
    const existing = editor.files.find((f) => f.path === path);
    if (existing) {
      if (baseRevision !== undefined && baseRevision !== null && baseRevision !== existing.revision) {
        throw new PlaygroundError(
          COMMAND_ERROR_CODES.FILE_REVISION_CONFLICT,
          `file "${path}" is at revision ${existing.revision}, got baseRevision ${baseRevision}`,
          { details: { path, currentRevision: existing.revision } },
        );
      }
    } else if (baseRevision !== undefined && baseRevision !== null) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.FILE_REVISION_CONFLICT, `file "${path}" does not exist`, {
        details: { path, currentRevision: null },
      });
    }
    assertCapacity(path, content, existing?.path ?? null);
    const revision = (existing?.revision ?? 0) + 1;
    const language = languageForPath(path);
    let nextRevision = revision;
    store.transaction("code-editor", "editor", (draft) => {
      const idx = draft.files.findIndex((f) => f.path === path);
      const entry = {
        path,
        language,
        revision,
        dirty: false,
        sizeBytes: byteLength(content),
      };
      if (idx >= 0) draft.files[idx] = entry;
      else draft.files.push(entry);
      draft.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      draft.buffers[path] = content;
      nextRevision = revision;
    });
    if (!quiet) {
      const diagnostics = syntaxFor(path, content);
      store.transaction("code-editor", "editor", (draft) => {
        const others = draft.diagnostics.filter((d) => d.file !== path || d.source !== "scaffold-parser");
        draft.diagnostics = [...others, ...diagnostics].slice(0, EDITOR_LIMITS.maxDiagnostics);
      });
      bus.publish({
        kind: "event",
        type: "editor.diagnostics.updated",
        source: "code-editor",
        target: "*",
        payload: { revision: nextRevision, diagnostics },
      });
    }
    return { path, revision: nextRevision, language, sizeBytes: byteLength(content), dirty: false };
  }

  function openInternal(path) {
    validateVirtualPath(path);
    const editor = store.read("editor");
    const file = editor.files.find((f) => f.path === path);
    if (!file) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `file "${path}" does not exist`);
    }
    store.transaction("code-editor", "editor", (draft) => {
      draft.openFile = path;
    });
    return { path, content: editor.buffers[path] ?? "", revision: file.revision, language: file.language };
  }

  bus.register("editor.file.open.request", async (msg) => openInternal(msg.payload?.path));

  bus.register("editor.file.save.request", async (msg) => {
    const { path, content, baseRevision } = msg.payload ?? {};
    return saveInternal({ path, content, baseRevision });
  });

  bus.register("editor.build.request", async (msg) => {
    const payload = msg.payload ?? {};
    const target = payload.target;
    if (!isPlainObject(target) || typeof target.mcu !== "string" || typeof target.chip !== "string" || !TARGET_ARCHES.includes(target.arch)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "build target requires {mcu, chip, arch}");
    }
    const editor = store.read("editor");
    const files = Array.isArray(payload.files)
      ? payload.files.map((f) => ({ path: validateVirtualPath(f.path), content: String(f.content ?? "") }))
      : editor.files.map((f) => ({ path: f.path, content: editor.buffers[f.path] ?? "" }));
    if (files.length === 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.BUILD, "no source files to build");
    }
    const flags = Array.isArray(payload.flags) ? [...payload.flags] : [];
    const canonicalInput = {
      schema_version: "1.0",
      project_id: store.read("project").projectId,
      target: { mcu: target.mcu, chip: target.chip, arch: target.arch },
      files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      flags,
      toolchain: TOOLCHAIN,
    };
    const cacheKey = sha256Hex(JSON.stringify(canonicalInput));
    const diagnostics = [];
    for (const file of files) {
      diagnostics.push(...computeSyntaxDiagnostics(file.path, file.content, languageForPath(file.path)));
    }
    const errors = diagnostics.filter((d) => d.severity === "error");

    store.transaction("code-editor", "editor", (draft) => {
      draft.buildStatus = "running";
    });

    let result;
    if (errors.length > 0) {
      result = { ok: false, diagnostics, cacheKey, durationMs: 0 };
    } else {
      let cached = buildCache.get(cacheKey);
      if (!cached) {
        const bytes = new Uint8Array(32);
        const hex = cacheKey;
        for (let i = 0; i < 32; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        const artifact = {
          kind: "elf",
          bytes,
          sha256: sha256Hex(bytes),
          sizeBytes: bytes.length,
          target: target.chip,
        };
        cached = { artifact, diagnostics, stdout: `mock build ok (${files.length} files)\n`, stderr: "" };
        buildCache.set(cacheKey, cached);
      }
      artifacts.set(cached.artifact.sha256, cached.artifact.bytes);
      result = {
        ok: true,
        artifact: {
          kind: cached.artifact.kind,
          sha256: cached.artifact.sha256,
          sizeBytes: cached.artifact.sizeBytes,
          target: cached.artifact.target,
        },
        diagnostics,
        cacheKey,
        durationMs: 0,
      };
    }

    store.transaction("code-editor", "editor", (draft) => {
      draft.buildStatus = result.ok ? "succeeded" : "failed";
      draft.lastBuild = {
        ok: result.ok,
        cacheKey,
        diagnostics: result.diagnostics.length,
        finishedAtNs: store.read("simulation").timeNs,
      };
      if (result.ok) draft.lastArtifact = result.artifact;
      draft.diagnostics = result.diagnostics.slice(0, EDITOR_LIMITS.maxDiagnostics);
    });

    bus.publish({
      kind: "event",
      type: "editor.build.completed",
      source: "code-editor",
      target: "*",
      payload: {
        ok: result.ok,
        ...(result.artifact ? { artifact: result.artifact } : {}),
        diagnostics: result.diagnostics,
        cacheKey,
        durationMs: result.durationMs,
      },
    });
    return result;
  });

  bus.register("editor.artifact.load.request", async (msg) => {
    const payload = msg.payload ?? {};
    const requested = payload.artifact ?? {};
    const sha = requested.sha256 ?? store.read("editor").lastArtifact?.sha256;
    const bytes = sha ? artifacts.get(sha) : null;
    if (!bytes) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "artifact bytes are not available in this session; build or import it first");
    }
    const netlist = store.read("circuit").netlist;
    if (requested.target !== undefined && requested.target !== netlist.mcu?.chip) {
      throw new PlaygroundError(
        COMMAND_ERROR_CODES.ARTIFACT_TARGET_MISMATCH,
        `artifact targets "${requested.target}" but netlist MCU is "${netlist.mcu?.chip}"`,
        { details: { artifactTarget: requested.target, mcuChip: netlist.mcu?.chip ?? null } },
      );
    }
    // Emit LabWired board text from the edited netlist (§7.4, §9.5 step 2).
    const { chipYaml, systemYaml } = toBoardText(netlist, { analogStepNs: payload.options?.analogStepNs });
    const artifact = {
      kind: requested.kind ?? "elf",
      sha256: sha,
      sizeBytes: bytes.length,
      target: requested.target ?? netlist.mcu?.chip,
      bytes,
    };
    const response = await bus.request(
      "simulation.load.request",
      { artifact, board: { chipYaml, systemYaml }, options: payload.options ?? {} },
      { source: "code-editor", target: "simulation" },
    );
    if (!response.payload.ok) {
      const err = response.payload.error;
      throw new PlaygroundError(err.code, err.message, { retryable: err.retryable, details: err.details });
    }
    store.transaction("code-editor", "editor", (draft) => {
      draft.lastArtifact = { kind: artifact.kind, sha256: artifact.sha256, sizeBytes: artifact.sizeBytes, target: artifact.target };
    });
    return { loaded: true, artifactHash: artifact.sha256, simulation: response.payload.payload };
  });

  function updateBuffer(path, content) {
    validateVirtualPath(path);
    const editor = store.read("editor");
    if (!editor.files.some((f) => f.path === path)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `file "${path}" does not exist`);
    }
    assertCapacity(path, content, path);
    const diagnostics = syntaxFor(path, content);
    store.transaction("code-editor", "editor", (draft) => {
      const file = draft.files.find((f) => f.path === path);
      file.dirty = true;
      file.sizeBytes = byteLength(content);
      draft.buffers[path] = content;
      const others = draft.diagnostics.filter((d) => d.file !== path || d.source !== "scaffold-parser");
      draft.diagnostics = [...others, ...diagnostics].slice(0, EDITOR_LIMITS.maxDiagnostics);
    });
    bus.publish({
      kind: "event",
      type: "editor.diagnostics.updated",
      source: "code-editor",
      target: "*",
      payload: { revision: editor.files.find((f) => f.path === path).revision, diagnostics },
    });
    return { path, dirty: true, diagnostics };
  }

  function deleteFile(path) {
    validateVirtualPath(path);
    const editor = store.read("editor");
    if (!editor.files.some((f) => f.path === path)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `file "${path}" does not exist`);
    }
    store.transaction("code-editor", "editor", (draft) => {
      draft.files = draft.files.filter((f) => f.path !== path);
      delete draft.buffers[path];
      if (draft.openFile === path) draft.openFile = null;
      draft.diagnostics = draft.diagnostics.filter((d) => d.file !== path);
    });
    return { path, deleted: true };
  }

  function renameFile(from, to) {
    validateVirtualPath(from);
    validateVirtualPath(to);
    const editor = store.read("editor");
    const file = editor.files.find((f) => f.path === from);
    if (!file) throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `file "${from}" does not exist`);
    if (editor.files.some((f) => f.path === to)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `file "${to}" already exists`);
    }
    store.transaction("code-editor", "editor", (draft) => {
      const target = draft.files.find((f) => f.path === from);
      target.path = to;
      target.language = languageForPath(to);
      target.revision += 1;
      draft.buffers[to] = draft.buffers[from];
      delete draft.buffers[from];
      if (draft.openFile === from) draft.openFile = to;
      draft.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    });
    return { from, to, revision: file.revision + 1 };
  }

  function importArtifact({ kind, bytes, target }) {
    if (!ARTIFACT_KINDS.includes(kind)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `artifact kind must be one of ${ARTIFACT_KINDS.join(", ")}`);
    }
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, "artifact bytes must be a non-empty Uint8Array");
    }
    const sha256 = sha256Hex(bytes);
    artifacts.set(sha256, bytes);
    const artifact = { kind, sha256, sizeBytes: bytes.length, target };
    store.transaction("code-editor", "editor", (draft) => {
      draft.lastArtifact = artifact;
    });
    return artifact;
  }

  seed();

  return {
    id: "code-editor",
    openFile: openInternal,
    updateBuffer,
    deleteFile,
    renameFile,
    importArtifact,
    artifactBytes: (sha256) => artifacts.get(sha256) ?? null,
    getFile: (path) => store.read("editor").buffers[path] ?? null,
  };
}
