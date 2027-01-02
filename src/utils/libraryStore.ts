import { Store } from "@tauri-apps/plugin-store";
import type { Library, LibraryEntry, ReadingState } from "../types/library";
import { normalizePath } from "./folderUtils";
import { setEntryMetaFields, batchSetEntryMeta, batchUpdateMetaTags, getAllEntryMeta, markMetaInProgress, replaceAllEntryMeta, type EntryMeta } from "./entryMetaStore";
import { publishLibraryChange, type EntriesChange, type EntryPatch } from "./librarySync";
import type { TagUpdate } from "./mergeTags";
import { migrateReadingProgress } from "./readingProgressStore";
import { withStoreLock } from "./storeLock";
import { getSeriesLinks, replaceSeriesLinks, type SeriesLink } from "./anilistStore";

const STORE_FILE = ".library.dat";
const LIBRARIES_KEY = "libraries";

let storePromise: Promise<Store> | null = null;
const getStore = () => (storePromise ??= Store.load(STORE_FILE));

const entriesKey = (libraryId: string) => `entries:${libraryId}`;

export async function getLibraries(): Promise<Library[]> {
  const store = await getStore();
  return (await store.get<Library[]>(LIBRARIES_KEY)) ?? [];
}

export function addLibrary(name: string, rootPath: string): Promise<Library> {
  return withStoreLock(STORE_FILE, async () => {
    const store = await getStore();
    const libraries = await getLibraries();
    const library: Library = { id: crypto.randomUUID(), name, rootPath };
    await store.set(LIBRARIES_KEY, [...libraries, library]);
    await store.save();
    publishLibraryChange({ kind: "libraries" });
    return library;
  });
}

export function removeLibrary(id: string): Promise<void> {
  return withStoreLock(STORE_FILE, async () => {
    const store = await getStore();
    const libraries = await getLibraries();
    await store.set(LIBRARIES_KEY, libraries.filter((l) => l.id !== id));
    await store.delete(entriesKey(id));
    await store.save();
    publishLibraryChange({ kind: "libraries" });
  });
}

export async function getEntries(libraryId: string): Promise<LibraryEntry[]> {
  const store = await getStore();
  const raw = (await store.get<LibraryEntry[]>(entriesKey(libraryId))) ?? [];
  return raw.map((e) => ({
    ...e,
    readingState: (e.readingState as ReadingState | undefined) ?? "unread",
  }));
}

/** Resolves an entry by path, with its sticky metadata applied (the copy in the library can lag behind it). */
export async function getEntryByPath(libraryId: string, path: string): Promise<LibraryEntry | null> {
  const entries = await getEntries(libraryId);
  const target = normalizePath(path);
  const entry = entries.find((e) => normalizePath(e.currentPath) === target);
  if (!entry) return null;
  const meta = await getAllEntryMeta();
  return { ...entry, ...meta[entry.id] };
}

type EntriesWrite = { entries: LibraryEntry[]; change: EntriesChange };

/**
 * Locked read-modify-write of a library's entries. `mutate` returns the list to store along with
 * what changed in it, which is announced to the other windows, or null to write nothing. Does
 * nothing for a removed library: a scan can still be finishing.
 */
function mutateEntries(
  libraryId: string,
  mutate: (entries: LibraryEntry[]) => EntriesWrite | null | Promise<EntriesWrite | null>,
): Promise<void> {
  return withStoreLock(STORE_FILE, async () => {
    if (!(await getLibraries()).some((l) => l.id === libraryId)) return;
    const next = await mutate(await getEntries(libraryId));
    if (!next) return;
    const store = await getStore();
    await store.set(entriesKey(libraryId), next.entries);
    // Every window reads this same in-memory store, so there is no need to wait for the disk.
    publishLibraryChange({ kind: "entries", libraryId, at: Date.now(), ...next.change });
    await store.save();
  });
}

/**
 * Patches existing entries and inserts new ones in a single write. Patches for ids no longer
 * stored are ignored, and so are `added` entries whose id already is.
 */
export async function applyEntryChanges(
  libraryId: string,
  patches: EntryPatch[],
  added: LibraryEntry[] = [],
): Promise<void> {
  if (patches.length === 0 && added.length === 0) return;
  await mutateEntries(libraryId, (entries) => {
    const byId = new Map(entries.map((e) => [e.id, e]));
    const inserted = new Map(added.filter((e) => !byId.has(e.id)).map((e) => [e.id, e]));
    const applied = patches.filter(({ id }) => byId.has(id));
    for (const { id, patch } of applied) Object.assign(byId.get(id)!, patch);
    if (applied.length === 0 && inserted.size === 0) return null;
    const newEntries = [...inserted.values()];
    return { entries: [...entries, ...newEntries], change: { patches: applied, added: newEntries } };
  });
}

export const updateEntry = (id: string, libraryId: string, patch: Partial<LibraryEntry>) =>
  applyEntryChanges(libraryId, [{ id, patch }]);

export const removeEntry = (id: string, libraryId: string) =>
  mutateEntries(libraryId, (entries) => ({
    entries: entries.filter((e) => e.id !== id),
    change: { removed: [id] },
  }));

/** Gives an entry a new identity after its file was renamed, replacing any entry that already had it. */
export const renameEntry = (
  id: string,
  libraryId: string,
  patch: Pick<LibraryEntry, "id" | "filename" | "currentPath" | "autoTags">,
) =>
  mutateEntries(libraryId, (entries) => ({
    entries: entries.filter((e) => e.id !== patch.id).map((e) => (e.id === id ? { ...e, ...patch } : e)),
    change: { patches: [{ id, patch }] },
  }));

export type EntryMove = { id: string; from: string; to: string };

/**
 * Points entries at their files' new paths, taking the path-keyed reading progress along.
 * Progress goes first: if the path write never happens, the next scan relocates the entry
 * and finds its progress already in place.
 */
export async function relocateEntries(
  libraryId: string,
  moves: EntryMove[],
  options?: { overwriteProgress?: boolean },
): Promise<void> {
  await migrateReadingProgress(moves, options);
  await applyEntryChanges(libraryId, moves.map(({ id, to }) => ({ id, patch: { currentPath: to } })));
}

/**
 * Copies metadata that is "sticky to the file" from entryMetaStore (keyed by entry id, so it
 * survives a library delete + re-add) to the library's entries. Every change to it is written there
 * first and then copied, read under the lock: whatever the order of two windows' writes, the entries
 * end up like the metadata, and a window told of the change finds it there already.
 */
const copyMetaToEntries = (
  libraryId: string,
  ids: string[],
  fields: (keyof EntryMeta)[],
  extra: Partial<LibraryEntry> = {},
) =>
  mutateEntries(libraryId, async (entries) => {
    const meta = await getAllEntryMeta();
    const targetIds = new Set(ids);
    const patchById = new Map<string, Partial<LibraryEntry>>();
    for (const { id } of entries) {
      if (!targetIds.has(id)) continue;
      const copied = meta[id] ? Object.fromEntries(fields.map((f) => [f, meta[id][f]])) : {};
      patchById.set(id, { ...extra, ...copied });
    }
    if (patchById.size === 0) return null;
    return {
      entries: entries.map((e) => ({ ...e, ...patchById.get(e.id) })),
      change: { patches: [...patchById].map(([id, patch]) => ({ id, patch })) },
    };
  });

/**
 * Tells the other windows of a metadata change before saving it, which takes a while in a big library.
 * The values that end up stored are announced again by copyMetaToEntries, and those are final.
 */
const announceMeta = (libraryId: string, ids: string[], patch: EntryMeta) =>
  publishLibraryChange({ kind: "entries", libraryId, at: Date.now(), patches: ids.map((id) => ({ id, patch })) });

export const setFavorite = async (id: string, libraryId: string, value: boolean) => {
  announceMeta(libraryId, [id], { isFavorite: value });
  await setEntryMetaFields(id, { isFavorite: value });
  await copyMetaToEntries(libraryId, [id], ["isFavorite"]);
};

export const setReadingState = (id: string, libraryId: string, state: ReadingState) =>
  batchSetReadingState(libraryId, [id], state);

export const setRating = async (id: string, libraryId: string, rating: number | undefined) => {
  announceMeta(libraryId, [id], { rating });
  await setEntryMetaFields(id, { rating });
  await copyMetaToEntries(libraryId, [id], ["rating"]);
};

/** Records that a file was opened: its open time and, unless already completed, "in_progress". */
export const markOpened = async (entry: LibraryEntry, timestamp: number) => {
  await markMetaInProgress(entry.id, entry.readingState);
  await copyMetaToEntries(entry.libraryId, [entry.id], ["readingState"], { lastOpenedAt: timestamp });
};

export const setTotalPages = (id: string, libraryId: string, total: number) =>
  updateEntry(id, libraryId, { totalPages: total });

export const clearAllTotalPages = (libraryId: string) =>
  mutateEntries(libraryId, (entries) => ({
    entries: entries.map((e) => ({ ...e, totalPages: undefined })),
    change: { patches: entries.map(({ id }) => ({ id, patch: { totalPages: undefined } })) },
  }));

export async function exportLibraryData(): Promise<{
  libraries: Library[];
  entries: Record<string, LibraryEntry[]>;
  entryMeta: Record<string, EntryMeta>;
  anilistLinks: Record<string, SeriesLink>;
}> {
  const libraries = await getLibraries();
  const entries: Record<string, LibraryEntry[]> = {};
  for (const lib of libraries) {
    entries[lib.id] = await getEntries(lib.id);
  }
  const entryMeta = await getAllEntryMeta();
  const anilistLinks = await getSeriesLinks();
  return { libraries, entries, entryMeta, anilistLinks };
}

export async function importLibraryData(data: {
  libraries: Library[];
  entries: Record<string, LibraryEntry[]>;
  entryMeta?: Record<string, EntryMeta>;
  anilistLinks?: Record<string, SeriesLink>;
}): Promise<void> {
  await withStoreLock(STORE_FILE, async () => {
    const store = await getStore();
    await store.set(LIBRARIES_KEY, data.libraries);
    for (const [libId, libEntries] of Object.entries(data.entries)) {
      await store.set(entriesKey(libId), libEntries);
    }
    await store.save();
  });
  // entryMeta is optional so backups predating the sticky-metadata feature still import.
  if (data.entryMeta) await replaceAllEntryMeta(data.entryMeta);
  if (data.anilistLinks) await replaceSeriesLinks(data.anilistLinks);
  publishLibraryChange({ kind: "imported" });
}

export async function batchSetReadingState(libraryId: string, ids: string[], state: ReadingState): Promise<void> {
  announceMeta(libraryId, ids, { readingState: state });
  await batchSetEntryMeta(ids.map((id) => ({ id, meta: { readingState: state } })));
  await copyMetaToEntries(libraryId, ids, ["readingState"]);
}

export async function batchUpdateCustomTags(libraryId: string, updates: TagUpdate[]): Promise<void> {
  await batchUpdateMetaTags(updates);
  await copyMetaToEntries(libraryId, updates.map((u) => u.id), ["customTags"]);
}
