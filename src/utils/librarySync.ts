import type { LibraryEntry } from "../types/library";

export type EntryPatch = { id: string; patch: Partial<LibraryEntry> };

/** What one write did to a library's entries. A patch that carries a new `id` is a rename. */
export type EntriesChange = { patches?: EntryPatch[]; added?: LibraryEntry[]; removed?: string[] };

export type EntriesLibraryChange = { kind: "entries"; libraryId: string; at: number } & EntriesChange;

export type LibraryChange =
  | EntriesLibraryChange
  | { kind: "page"; path: string; page: number }
  | { kind: "libraries" }
  | { kind: "imported" };

const STICKY_FIELDS = new Set<string>(["customTags", "isFavorite", "rating", "readingState"] satisfies (keyof LibraryEntry)[]);

// A BroadcastChannel never delivers to itself, so with one per window only the other windows hear a change.
const channel = new BroadcastChannel("kreader-library");

// Messages from another window can arrive after a newer write made here. Every write is stamped while
// it holds the store lock, and the time of the last one to each field tells which value is current.
const lastWrites = new Map<string, number>();
const fieldKey = (libraryId: string, id: string, field: string) =>
  STICKY_FIELDS.has(field) ? `${id}|${field}` : `${libraryId}|${id}|${field}`;

function recordWrites(change: LibraryChange) {
  if (change.kind !== "entries") return;
  for (const { id, patch } of change.patches ?? []) {
    for (const field of Object.keys(patch)) {
      const key = fieldKey(change.libraryId, id, field);
      lastWrites.set(key, Math.max(lastWrites.get(key) ?? 0, change.at));
    }
  }
}

type LibraryChangeListener = (change: LibraryChange, isLocal: boolean) => void;
const listeners = new Set<LibraryChangeListener>();

export function publishLibraryChange(change: LibraryChange) {
  recordWrites(change);
  channel.postMessage(change);
  listeners.forEach((listener) => listener(change, true));
}

/** Calls `listener` with every change, `isLocal` for those made in this window. Returns the unsubscribe function. */
export function onLibraryChange(listener: LibraryChangeListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

channel.onmessage = ({ data }: MessageEvent<LibraryChange>) => {
  recordWrites(data);
  listeners.forEach((listener) => listener(data, false));
};

const isSameValue = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

/**
 * Applies another window's change to a rendered list, skipping fields written since. Applying it
 * twice is harmless, and the same list comes back if nothing changes. Entries of other libraries only take the metadata that belongs to the file.
 */
export function applyEntriesChange(
  entries: LibraryEntry[],
  change: EntriesLibraryChange,
  activeLibraryId: string | null,
): LibraryEntry[] {
  const { libraryId, at, patches = [], added = [], removed = [] } = change;
  const patchById = new Map(patches.map(({ id, patch }) => [id, patch]));
  const ids = new Set(entries.map((e) => e.id));
  const replacedIds = new Set(
    patches.flatMap(({ id, patch }) => (patch.id && patch.id !== id && ids.has(id) ? [patch.id] : [])),
  );
  const removedIds = new Set(removed);

  let hasPatched = false;
  const next = entries
    .filter((e) => e.libraryId !== libraryId || !(removedIds.has(e.id) || replacedIds.has(e.id)))
    .map((e) => {
      const patch = patchById.get(e.id);
      if (!patch) return e;
      const current = Object.entries(patch).filter(([field]) =>
        (e.libraryId === libraryId || STICKY_FIELDS.has(field))
        && (lastWrites.get(fieldKey(libraryId, e.id, field)) ?? 0) <= at
        && !isSameValue(e[field as keyof LibraryEntry], patch[field as keyof LibraryEntry]));
      if (current.length === 0) return e;
      hasPatched = true;
      return { ...e, ...Object.fromEntries(current) };
    });
  if (libraryId === activeLibraryId) next.push(...added.filter((e) => !ids.has(e.id)));
  return hasPatched || next.length !== entries.length ? next : entries;
}
