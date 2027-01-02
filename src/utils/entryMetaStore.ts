import { Store } from "@tauri-apps/plugin-store";
import type { ReadingState, Tag } from "../types/library";
import { mergeTags, type TagUpdate } from "./mergeTags";
import { withStoreLock } from "./storeLock";

const STORE_FILE = ".entry-meta.dat";
const META_KEY = "entry-meta";

/**
 * User-authored metadata that "sticks to the file", keyed by entry id
 * (`{filename}::{sizeBytes}`) and independent of any library. This is what lets
 * tags/favorite/rating/readingState survive a library delete + re-add. All
 * fields are optional so partial write-through merges and migration backfills
 * can coexist; the library entry remains the live mirror used by the UI.
 */
export type EntryMeta = {
  customTags?: Tag[];
  isFavorite?: boolean;
  rating?: number;
  readingState?: ReadingState;
};

let storePromise: Promise<Store> | null = null;
const getStore = () => (storePromise ??= Store.load(STORE_FILE));

async function readAll(store: Store): Promise<Record<string, EntryMeta>> {
  return (await store.get<Record<string, EntryMeta>>(META_KEY)) ?? {};
}

export async function getEntryMetaMap(): Promise<Map<string, EntryMeta>> {
  const store = await getStore();
  return new Map(Object.entries(await readAll(store)));
}

export async function getAllEntryMeta(): Promise<Record<string, EntryMeta>> {
  const store = await getStore();
  return readAll(store);
}

/** Locked read-modify-write of every record. `mutate` returns the records to store, or null to write nothing. */
function mutateMeta(
  mutate: (all: Record<string, EntryMeta>) => Record<string, EntryMeta> | null,
): Promise<void> {
  return withStoreLock(STORE_FILE, async () => {
    const store = await getStore();
    const next = mutate(await readAll(store));
    if (!next) return;
    await store.set(META_KEY, next);
    await store.save();
  });
}

export const replaceAllEntryMeta = (records: Record<string, EntryMeta>) => mutateMeta(() => records);

/** Removes the records for `ids` (used when "forgetting" a deleted library). */
export async function deleteEntryMeta(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await mutateMeta((all) => {
    const present = ids.filter((id) => id in all);
    for (const id of present) delete all[id];
    return present.length > 0 ? all : null;
  });
}

/**
 * Moves the meta record from `oldId` to `newId` (used when a file is renamed,
 * which changes its id). Merges onto any existing record at `newId` and deletes
 * the old key. No-op if there is no record at `oldId`.
 */
export async function renameEntryMeta(oldId: string, newId: string): Promise<void> {
  if (oldId === newId) return;
  await mutateMeta((all) => {
    if (!(oldId in all)) return null;
    all[newId] = { ...all[newId], ...all[oldId] };
    delete all[oldId];
    return all;
  });
}

export const setEntryMetaFields = (id: string, patch: EntryMeta) => batchSetEntryMeta([{ id, meta: patch }]);

export async function batchSetEntryMeta(updates: { id: string; meta: EntryMeta }[]): Promise<void> {
  if (updates.length === 0) return;
  await mutateMeta((all) => {
    for (const { id, meta } of updates) all[id] = { ...all[id], ...meta };
    return all;
  });
}

export async function batchUpdateMetaTags(updates: TagUpdate[]): Promise<void> {
  if (updates.length === 0) return;
  await mutateMeta((all) => {
    for (const update of updates) {
      const meta = all[update.id];
      all[update.id] = { ...meta, customTags: mergeTags(update, meta?.customTags ?? update.before) };
    }
    return all;
  });
}

/** Sets "in_progress" unless the file is already completed, also by another window (`fallback`: its state if not recorded). */
export const markMetaInProgress = (id: string, fallback: ReadingState): Promise<void> =>
  mutateMeta((all) => {
    if ((all[id]?.readingState ?? fallback) === "completed") return null;
    all[id] = { ...all[id], readingState: "in_progress" };
    return all;
  });

/** Like batchSetEntryMeta, but fields already recorded win over the given ones. */
export async function backfillEntryMeta(updates: { id: string; meta: EntryMeta }[]): Promise<void> {
  if (updates.length === 0) return;
  await mutateMeta((all) => {
    for (const { id, meta } of updates) all[id] = { ...meta, ...all[id] };
    return all;
  });
}
