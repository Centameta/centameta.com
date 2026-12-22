// Single-owner slice store (§5.1–§5.3).
//
// Every slice has exactly one owning pane. `transaction(owner, slice, mutator)`
// rejects any writer that is not the owner, bumps the slice revision, and
// notifies subscribers. Values are structured-cloned on write and deep-frozen
// on read so cross-pane mutation is impossible by accident.

import { PlaygroundError, COMMAND_ERROR_CODES, isPlainObject } from "./contracts.mjs";

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function clone(value) {
  return structuredClone(value);
}

/**
 * @param {Record<string, {owner: string, value: any}>} initialSlices
 */
export function createStore(initialSlices) {
  const slices = new Map();
  for (const [name, def] of Object.entries(initialSlices)) {
    if (!isPlainObject(def) || typeof def.owner !== "string") {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `slice "${name}" requires an owner`);
    }
    slices.set(name, {
      owner: def.owner,
      value: deepFreeze(clone(def.value ?? {})),
      revision: 0,
    });
  }
  const listeners = new Set();

  function assertSlice(name) {
    const slice = slices.get(name);
    if (!slice) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `unknown store slice "${name}"`);
    }
    return slice;
  }

  function read(name) {
    return assertSlice(name).value;
  }

  function revision(name) {
    return assertSlice(name).revision;
  }

  function ownerOf(name) {
    return assertSlice(name).owner;
  }

  function sliceNames() {
    return [...slices.keys()];
  }

  function transaction(owner, name, mutator) {
    const slice = assertSlice(name);
    if (slice.owner !== owner) {
      throw new PlaygroundError(
        COMMAND_ERROR_CODES.VALIDATION,
        `slice "${name}" is owned by "${slice.owner}"; "${owner}" may not write it`,
        { details: { slice: name, owner: slice.owner, writer: owner } },
      );
    }
    const draft = clone(slice.value);
    const result = mutator(draft);
    const next = result === undefined ? draft : result;
    if (!isPlainObject(next) && !Array.isArray(next)) {
      throw new PlaygroundError(COMMAND_ERROR_CODES.VALIDATION, `slice "${name}" must stay an object/array`);
    }
    if (JSON.stringify(next) === JSON.stringify(slice.value)) {
      return { changed: false, state: slice.value, revision: slice.revision };
    }
    slice.value = deepFreeze(clone(next));
    slice.revision += 1;
    const event = { slice: name, owner, revision: slice.revision, value: slice.value };
    for (const entry of [...listeners]) {
      if (entry.slice !== null && entry.slice !== name) continue;
      try {
        entry.fn(event);
      } catch (err) {
        // Listener failures must never corrupt a committed transaction.
        // eslint-disable-next-line no-console
        console.error(`store listener failed for "${name}":`, err);
      }
    }
    return { changed: true, state: slice.value, revision: slice.revision };
  }

  function subscribe(sliceName, fn) {
    if (sliceName !== null) assertSlice(sliceName);
    const entry = { slice: sliceName, fn };
    listeners.add(entry);
    return () => listeners.delete(entry);
  }

  function snapshot() {
    const out = {};
    for (const [name, slice] of slices) {
      out[name] = { owner: slice.owner, revision: slice.revision, value: clone(slice.value) };
    }
    return out;
  }

  return { read, revision, ownerOf, sliceNames, transaction, subscribe, snapshot };
}
