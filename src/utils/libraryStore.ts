import { Store } from "@tauri-apps/plugin-store";
import type { Library, LibraryEntry, ReadingState } from "../types/library";
import { normalizePath } from "./folderUtils";
import { setEntryMetaFields, batchSetEntryMeta, batchUpdateMetaTags, getAllEntryMeta, replaceAllEntryMeta, type EntryMeta } from "./entryMetaStore";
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

/**
 * Locked read-modify-write of a library's entries. `mutate` returns the list to store, or null to
 * write nothing. Does nothing for a removed library: a scan can still be finishing.
 */
function mutateEntries(
  libraryId: string,
  mutate: (entries: LibraryEntry[]) => LibraryEntry[] | null | Promise<LibraryEntry[]>,
): Promise<void> {
  return withStoreLock(STORE_FILE, async () => {
    if (!(await getLibraries()).some((l) => l.id === libraryId)) return;
    const next = await mutate(await getEntries(libraryId));
    if (!next) return;
    const store = await getStore();
    await store.set(entriesKey(libraryId), next);
    await store.save();
  });
}

export type EntryPatch = { id: string; patch: Partial<LibraryEntry> };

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
    let changed = inserted.size > 0;
    for (const { id, patch } of patches) {
      const entry = byId.get(id);
      if (!entry) continue;
      Object.assign(entry, patch);
      changed = true;
    }
    return changed ? [...entries, ...inserted.values()] : null;
  });
}

export const updateEntry = (id: string, libraryId: string, patch: Partial<LibraryEntry>) =>
  applyEntryChanges(libraryId, [{ id, patch }]);

export const removeEntry = (id: string, libraryId: string) =>
  mutateEntries(libraryId, (entries) => entries.filter((e) => e.id !== id));

/** Gives an entry a new identity after its file was renamed, replacing any entry that already had it. */
export const renameEntry = (
  id: string,
  libraryId: string,
  patch: Pick<LibraryEntry, "id" | "filename" | "currentPath" | "autoTags">,
) =>
  mutateEntries(libraryId, (entries) =>
    entries.filter((e) => e.id !== patch.id).map((e) => (e.id === id ? { ...e, ...patch } : e)),
  );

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

// These fields are "sticky to the file" — every write also mirrors into
// entryMetaStore (keyed by entry id) so they survive a library delete + re-add.
export const setFavorite = async (id: string, libraryId: string, value: boolean) => {
  await updateEntry(id, libraryId, { isFavorite: value });
  await setEntryMetaFields(id, { isFavorite: value });
};

export const setReadingState = async (id: string, libraryId: string, state: ReadingState) => {
  await updateEntry(id, libraryId, { readingState: state });
  await setEntryMetaFields(id, { readingState: state });
};

export const setRating = async (id: string, libraryId: string, rating: number | undefined) => {
  await updateEntry(id, libraryId, { rating });
  await setEntryMetaFields(id, { rating });
};

/** Records that a file was opened: its open time and, unless already completed, "in_progress". */
export const markOpened = async (entry: LibraryEntry, timestamp: number) => {
  // Another window may have finished the file since `entry` was read.
  const current = (await getAllEntryMeta())[entry.id]?.readingState ?? entry.readingState;
  const state = current === "completed" ? {} : { readingState: "in_progress" as const };
  await updateEntry(entry.id, entry.libraryId, { lastOpenedAt: timestamp, ...state });
  if (state.readingState) await setEntryMetaFields(entry.id, state);
};

export const setTotalPages = (id: string, libraryId: string, total: number) =>
  updateEntry(id, libraryId, { totalPages: total });

export const clearAllTotalPages = (libraryId: string) =>
  mutateEntries(libraryId, (entries) => entries.map((e) => ({ ...e, totalPages: undefined })));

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
}

export async function batchSetReadingState(libraryId: string, ids: string[], state: ReadingState): Promise<void> {
  await applyEntryChanges(libraryId, ids.map((id) => ({ id, patch: { readingState: state } })));
  await batchSetEntryMeta(ids.map((id) => ({ id, meta: { readingState: state } })));
}

export async function batchUpdateCustomTags(libraryId: string, updates: TagUpdate[]): Promise<void> {
  await batchUpdateMetaTags(updates);
  const ids = new Set(updates.map((u) => u.id));
  // The entries copy the merged tags instead of merging on their own: theirs may lag behind, as
  // with a file tagged from another library. Read under the lock, so the last write has the latest.
  await mutateEntries(libraryId, async (entries) => {
    const meta = await getAllEntryMeta();
    return entries.map((e) => (ids.has(e.id) ? { ...e, customTags: meta[e.id]?.customTags ?? [] } : e));
  });
}
