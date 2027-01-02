import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { rename, mkdir, exists } from "@tauri-apps/plugin-fs";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

import type { Library, LibraryEntry, ReadingState, SortDirection, SortField, Tag, ViewMode } from "../types/library";
import {
  getLibraries,
  addLibrary,
  removeLibrary,
  getEntries,
  applyEntryChanges,
  relocateEntries,
  renameEntry,
  removeEntry,
  setFavorite,
  setRating,
  setReadingState,
  markOpened,
  setTotalPages,
  clearAllTotalPages,
  batchUpdateCustomTags,
  batchSetReadingState,
  type EntryMove,
} from "../utils/libraryStore";
import { applyEntriesChange, onLibraryChange, type EntriesLibraryChange, type LibraryChange } from "../utils/librarySync";
import { mergeTags, type TagUpdate } from "../utils/mergeTags";
import { getEntryMetaMap, backfillEntryMeta, deleteEntryMeta, renameEntryMeta, type EntryMeta } from "../utils/entryMetaStore";
import { countPages } from "../utils/countPages";
import { clearThumbnailDiskCache } from "../utils/thumbnails";
import { getLibraryViewMode, saveLibraryViewMode, getShowItemCount, saveShowItemCount, getSavedFolderFilter, saveFolderFilter, getFavoritesFilter, saveFavoritesFilter, getAniListPanelFolder, saveAniListPanelFolder, getKeepDataOnRemove, getLastLibraryId, saveLastLibraryId, getRecentTags, pushRecentTags, removeRecentTags } from "../utils/settingsStore";
import { getAllPageProgress, migrateReadingProgress } from "../utils/readingProgressStore";
import { compareNatural, compareText } from "../utils/compareNames";
import { parseAutoTags } from "../utils/parseTags";
import { seriesFolderName, syncCompletedEntries } from "../utils/anilistSync";
import { getSeriesLinks, setSeriesLink, type SeriesLink } from "../utils/anilistStore";
import { getRelativeFolder, basename, dirname, normalizePath } from "../utils/folderUtils";
import { pickContinueTarget } from "../utils/continueReading";
import { LibraryDetailsRow, COL_WIDTHS, COL_STAR, COL_RATING } from "./LibraryDetailsRow";
import LibraryCard from "./LibraryCard";
import TagEditor from "./TagEditor";
import TagManager from "./TagManager";
import Modal from "./Modal";
import ResolveLocationModal from "./ResolveLocationModal";
import ContextMenu from "./ContextMenu";
import AniListLinkModal from "./AniListLinkModal";
import AniListSeriesPanel from "./AniListSeriesPanel";
import ContinueButton from "./ContinueButton";
import FilterDropdown from "./FilterDropdown";
import Button from "./Button";

type ScannedFile = {
  path: string;
  filename: string;
  size_bytes: number;
  modified_secs: number;
};

type ContextMenuState = {
  x: number;
  y: number;
  entries: LibraryEntry[];
};

type EntryPatch = Partial<LibraryEntry> | ((entry: LibraryEntry) => Partial<LibraryEntry>);
type EntryPatches = Map<string, EntryPatch>;

const patchEntries = (entries: LibraryEntry[], patches: EntryPatches) =>
  entries.map((e) => {
    const patch = patches.get(e.id);
    return patch ? { ...e, ...(typeof patch === "function" ? patch(e) : patch) } : e;
  });

function withoutIds<T extends Set<string> | Map<string, unknown>>(collection: T, ids: string[]): T {
  if (!ids.some((id) => collection.has(id))) return collection;
  const next = (collection instanceof Set ? new Set(collection) : new Map(collection)) as T;
  for (const id of ids) next.delete(id);
  return next;
}

// Session-only tag filter — survives LibraryView unmount (reader open/close)
// but resets when the app is restarted.
let sessionSelectedTags: Set<string> = new Set();

// Session-only library scroll position — restored on LibraryView remount
// (reader open/close); resets on app restart.
let sessionScrollTop = 0;

function makeEntryId(filename: string, sizeBytes: number): string {
  return `${filename}::${sizeBytes}`;
}

function DetailsIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </svg>
  );
}

function GridIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" />
      <rect x="3" y="14" width="7" height="7" /><rect x="14" y="14" width="7" height="7" />
    </svg>
  );
}

// Folder-tree layout (rem). Each nesting level shifts the row right so the
// list reads as a hierarchy; base padding aligns the top level with the header.
const ROOT_FOLDER_PATH = "/";
// Enter on these keeps its own meaning instead of opening the Continue target.
const KEY_TARGET_CONTROLS = "input, textarea, select, button, a, [contenteditable]";
// Any of these on screen means Enter belongs to it, not to the library.
const OPEN_OVERLAY_SELECTOR = '[aria-modal="true"], [role="menu"]';
const FOLDER_BASE_PADDING_REM = 0.75;
const FOLDER_INDENT_REM = 0.85;

const PAGE_COUNT_FLUSH_MS = 3000;

// Characters not allowed in a filename on Windows (and unsafe cross-platform).
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|]/;

// Splits a filename into its base name and extension (incl. the dot). A leading
// dot (dotfile with no extension) is treated as all-base.
function splitFilename(filename: string): { base: string; ext: string } {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return { base: filename, ext: "" };
  return { base: filename.slice(0, dot), ext: filename.slice(dot) };
}

function RenameModal({
  entry,
  onRename,
  onClose,
}: {
  entry: LibraryEntry;
  // Returns false when the target name already exists on disk (kept open so the
  // user can pick another name); true closes the modal via the parent.
  onRename: (entry: LibraryEntry, newFilename: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { base, ext } = splitFilename(entry.filename);
  const [value, setValue] = useState(base);
  const [collision, setCollision] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus the field and pre-select the base name (not the extension) on open.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const trimmed = value.trim();
  const invalid = INVALID_FILENAME_CHARS.test(trimmed);
  const unchanged = trimmed === base;
  const canSave = trimmed !== "" && !invalid && !unchanged && !busy;

  async function handleSubmit() {
    if (!canSave) return;
    setBusy(true);
    setCollision(false);
    try {
      const ok = await onRename(entry, trimmed + ext);
      // false = destination already exists; keep open so the user can retry.
      if (!ok) setCollision(true);
    } catch {
      // Disk error (e.g. missing/locked file): unstick without a misleading
      // "already exists" message. The user can retry or cancel.
    } finally {
      setBusy(false);
    }
    // On success the parent unmounts this modal; the setBusy above is a no-op.
  }

  return (
    <Modal onClose={busy ? () => {} : onClose} panelClassName="max-w-md">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("library.renameTitle")}
        </h2>
        <button
          onClick={onClose}
          disabled={busy}
          className="text-lg leading-none opacity-60 hover:opacity-100"
          style={{ color: "var(--text-muted)" }}
        >
          ×
        </button>
      </div>
      <div className="flex items-center gap-1">
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => { setValue(e.target.value); setCollision(false); }}
          onKeyDown={(e) => { if (e.key === "Enter") handleSubmit(); }}
          className="flex-1 min-w-0 text-sm rounded-lg px-3 py-1.5 outline-none transition-colors bg-[var(--bg-tab-active)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] border border-[var(--border-nav)] focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--glow-soft)]"
        />
        {ext && (
          <span className="text-sm shrink-0 font-mono" style={{ color: "var(--text-muted)" }}>{ext}</span>
        )}
      </div>
      {invalid && (
        <p className="text-xs" style={{ color: "var(--color-danger)" }}>{t("library.renameInvalid")}</p>
      )}
      {collision && (
        <p className="text-xs" style={{ color: "var(--color-danger)" }}>{t("library.renameExists")}</p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          {t("library.cancel")}
        </Button>
        <Button variant="primary" onClick={handleSubmit} disabled={!canSave}>
          {t("library.renameBtn")}
        </Button>
      </div>
    </Modal>
  );
}

// Entries a move left in place: the name is taken in the destination, or the disk operation failed.
type MoveResult = { conflicts: LibraryEntry[]; failed: LibraryEntry[] };

function UnmovedList({ message, entries }: { message: string; entries: LibraryEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="text-xs" style={{ color: "var(--color-danger)" }}>
      <p>{message}</p>
      <ul className="mt-1 max-h-24 overflow-y-auto">
        {entries.map((e) => <li key={e.id} className="truncate" title={e.filename}>{e.filename}</li>)}
      </ul>
    </div>
  );
}

function MoveFolderModal({
  entries,
  folders,
  rootPath,
  onMove,
  onClose,
}: {
  entries: LibraryEntry[];
  folders: string[];
  rootPath: string;
  onMove: (entries: LibraryEntry[], folder: string) => Promise<MoveResult>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [unmoved, setUnmoved] = useState<MoveResult>({ conflicts: [], failed: [] });
  const [busy, setBusy] = useState(false);

  async function handleMove(folder: string) {
    setBusy(true);
    setUnmoved({ conflicts: [], failed: [] });
    try {
      setUnmoved(await onMove(entries, folder));
    } catch (err) {
      console.error("[move]", err);
      setUnmoved({ conflicts: [], failed: entries });
    } finally {
      setBusy(false);
    }
  }

  const currentFolders = new Set(entries.map((e) => getRelativeFolder(e.currentPath, rootPath)));
  const destinations = folders.filter((f) => !currentFolders.has(f));

  return (
    <Modal onClose={busy ? () => {} : onClose}>
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("library.moveToFolderTitle")}
        </h2>
        <button
          onClick={onClose}
          disabled={busy}
          className="text-lg leading-none opacity-60 hover:opacity-100"
          style={{ color: "var(--text-muted)" }}
        >
          ×
        </button>
      </div>
      <UnmovedList message={t("library.moveExists")} entries={unmoved.conflicts} />
      <UnmovedList message={t("library.moveFailed")} entries={unmoved.failed} />
      {destinations.length === 0 ? (
        <p className="text-xs py-2" style={{ color: "var(--text-muted)" }}>
          {t("library.moveNoDestinations")}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5 max-h-64 overflow-y-auto">
          {destinations.map((folder) => {
            const isRoot = folder === ROOT_FOLDER_PATH;
            const segments = isRoot ? [] : folder.split("/");
            const name = isRoot ? t("library.rootFolder") : segments[segments.length - 1];
            const paddingLeft = `${FOLDER_BASE_PADDING_REM + segments.length * FOLDER_INDENT_REM}rem`;
            return (
              <button
                key={folder}
                onClick={() => handleMove(folder)}
                disabled={busy}
                title={isRoot ? undefined : folder}
                className="group flex items-center gap-2 text-left text-xs py-2 pr-3 rounded border-l-2 border-transparent transition-colors hover:bg-[var(--bg-tab-active)] hover:border-[var(--color-selection)]"
                style={{ color: "var(--text-primary)", paddingLeft }}
              >
                <span aria-hidden="true">📁</span>
                <span className="truncate">{name}</span>
                <span
                  aria-hidden="true"
                  className="ml-auto opacity-0 group-hover:opacity-100 transition-opacity"
                  style={{ color: "var(--color-selection)" }}
                >
                  →
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

function DeleteConfirmModal({
  entries,
  onConfirm,
  onClose,
}: {
  entries: LibraryEntry[];
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  const message = entries.length === 1
    ? t("library.deleteConfirm", { name: entries[0].filename.replace(/\.[^.]+$/, "") })
    : t("library.deleteConfirmMany", { count: entries.length });

  return (
    <Modal onClose={onClose} panelClassName="max-w-sm">
      <div className="flex items-start gap-3.5">
        <span
          className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center"
          style={{ border: "1px solid var(--color-danger)", color: "var(--color-danger)" }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            <line x1="10" y1="11" x2="10" y2="17" />
            <line x1="14" y1="11" x2="14" y2="17" />
          </svg>
        </span>
        <p className="text-sm leading-relaxed pt-1" style={{ color: "var(--text-primary)" }}>{message}</p>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>
          {t("library.cancel")}
        </Button>
        <Button variant="danger" onClick={onConfirm}>
          {t("library.deleteConfirmBtn")}
        </Button>
      </div>
    </Modal>
  );
}

function RemoveLibraryConfirmModal({
  libraryName,
  keepData,
  onConfirm,
  onClose,
}: {
  libraryName: string;
  keepData: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const messageKey = keepData
    ? "library.removeLibraryConfirmKeep"
    : "library.removeLibraryConfirmForget";

  return (
    <Modal onClose={onClose} panelClassName="max-w-sm">
      <div className="flex items-start gap-3.5">
        <span
          className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center"
          style={{ border: "1px solid var(--color-danger)", color: "var(--color-danger)" }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </span>
        <p className="text-sm leading-relaxed pt-1" style={{ color: "var(--text-primary)" }}>
          {t(messageKey, { name: libraryName })}
        </p>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>
          {t("library.cancel")}
        </Button>
        <Button variant="danger" onClick={onConfirm}>
          {t("library.removeLibrary")}
        </Button>
      </div>
    </Modal>
  );
}

function PurgeGhostsModal({
  ghosts,
  onConfirm,
  onClose,
}: {
  ghosts: LibraryEntry[];
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);

  async function handleConfirm() {
    setLoading(true);
    await onConfirm();
  }

  return (
    <Modal onClose={loading ? () => {} : onClose} panelClassName="max-w-md">
      <div className="flex items-start gap-3.5">
        <span
          className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center"
          style={{ border: "1px solid var(--color-danger)", color: "var(--color-danger)" }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </span>
        <p className="text-sm leading-relaxed pt-1" style={{ color: "var(--text-primary)" }}>
          {t("library.purgeGhostsConfirm", { count: ghosts.length })}
        </p>
      </div>
      <div className="flex flex-col gap-0.5 max-h-52 overflow-y-auto">
        {ghosts.map((e) => (
          <div
            key={e.id}
            className="text-xs font-mono py-0.5 px-2 rounded"
            style={{ color: "var(--text-primary)" }}
            title={e.currentPath}
          >
            {e.filename}
          </div>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={loading}>
          {t("library.cancel")}
        </Button>
        <Button variant="danger" onClick={handleConfirm} disabled={loading}>
          {loading ? t("library.purgeGhostsBusy") : t("library.purgeGhostsBtn")}
        </Button>
      </div>
    </Modal>
  );
}

function LibraryView({
  onOpen,
  showProgressBar,
  showPageCount,
  favoritesRespectFolders,
  showMissingFiles,
  refreshTrigger,
  active = true,
}: {
  onOpen: (path: string, onComplete?: () => void, onPagesLoaded?: (total: number) => void, libraryId?: string) => void;
  showProgressBar: boolean;
  showPageCount: boolean;
  // When false (default), the favorites filter ignores the active folder
  // filter (shows favorites from every folder); when true, favorites are
  // intersected with the folder filter.
  favoritesRespectFolders: boolean;
  // When false, entries whose file is gone from disk stay stored (so they come
  // back with all their data if the file reappears) but aren't listed.
  showMissingFiles: boolean;
  refreshTrigger: number;
  // Whether the library is the currently visible view. LibraryView stays
  // mounted across reader sessions; this flips false while reading and back to
  // true on return, which triggers a background re-scan of the filesystem.
  active?: boolean;
}) {
  const { t } = useTranslation();
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [activeLibId, setActiveLibId] = useState<string | null>(null);
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const [notFoundIds, setNotFoundIds] = useState<Set<string>>(new Set());
  const [librariesLoaded, setLibrariesLoaded] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [search, setSearch] = useState("");
  const [searchAllLibrary, setSearchAllLibrary] = useState(false);
  const [sortField, setSortField] = useState<SortField>("name");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");
  const [viewMode, setViewMode] = useState<ViewMode>("details");
  const [showItemCount, setShowItemCount] = useState(true);
  const [showFavoritesOnly, setShowFavoritesOnly] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [tagEditorEntries, setTagEditorEntries] = useState<LibraryEntry[] | null>(null);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [recentTags, setRecentTags] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<Set<string>>(() => new Set(sessionSelectedTags));
  const [ambiguousCandidates, setAmbiguousCandidates] = useState<Map<string, string[]>>(new Map());
  const [resolveTarget, setResolveTarget] = useState<{ entry: LibraryEntry; candidates: string[] } | null>(null);
  const [selectedFolders, setSelectedFolders] = useState<Map<string, "full" | "partial">>(new Map());
  const [moveFolderTarget, setMoveFolderTarget] = useState<LibraryEntry[] | null>(null);
  const [renameTarget, setRenameTarget] = useState<LibraryEntry | null>(null);
  const [aniListLinkFolder, setAniListLinkFolder] = useState<string | null>(null);
  const [aniListPanelFolder, setAniListPanelFolder] = useState<string | null>(null);
  const [seriesLinks, setSeriesLinks] = useState<Record<string, SeriesLink>>({});
  const [availableFolders, setAvailableFolders] = useState<string[]>([]);
  const [deleteConfirmEntries, setDeleteConfirmEntries] = useState<LibraryEntry[] | null>(null);
  const [removeLibraryConfirm, setRemoveLibraryConfirm] = useState(false);
  const [purgeGhostsConfirm, setPurgeGhostsConfirm] = useState(false);
  // Read fresh when the confirm modal opens (the setting can change in
  // SettingsModal while LibraryView stays mounted), used for both the modal
  // wording and the purge decision below.
  const [keepDataOnRemove, setKeepDataOnRemove] = useState(true);
  const [pageMap, setPageMap] = useState<Map<string, number>>(new Map());
  const [bgScanQueue, setBgScanQueue] = useState<LibraryEntry[]>([]);

  // Stable refs used inside callbacks to avoid stale closures without adding
  // frequently-changing values to useCallback dependency arrays.
  const selectedIdsRef = useRef<Set<string>>(selectedIds);
  selectedIdsRef.current = selectedIds;
  const entriesRef = useRef<LibraryEntry[]>(entries);
  entriesRef.current = entries;
  // Read through refs so handleOpen and handleOpenAniList stay stable: every memoized row gets them.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const seriesLinksRef = useRef(seriesLinks);
  seriesLinksRef.current = seriesLinks;
  const contextMenuRef = useRef(contextMenu);
  contextMenuRef.current = contextMenu;
  const notFoundIdsRef = useRef<Set<string>>(notFoundIds);
  notFoundIdsRef.current = notFoundIds;
  const lastCtrlSelectedIdRef = useRef<string | null>(null);
  const sortedRef = useRef<LibraryEntry[]>([]);
  const folderFilterLoadedForLibRef = useRef<string | null>(null);
  const favoritesFilterLoadedForLibRef = useRef<string | null>(null);
  const aniListPanelLoadedForLibRef = useRef<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollRestoredRef = useRef(false);

  const activeLib = libraries.find((l) => l.id === activeLibId) ?? null;

  useEffect(() => {
    Promise.all([getLibraries(), getLastLibraryId()]).then(([libs, lastId]) => {
      setLibraries(libs);
      // The saved library may have been removed since; fall back to the first one.
      const restored = libs.find((l) => l.id === lastId) ?? libs[0];
      if (restored) setActiveLibId(restored.id);
      setLibrariesLoaded(true);
    });
    getLibraryViewMode().then(setViewMode);
    getShowItemCount().then(setShowItemCount);
    getRecentTags().then(setRecentTags);
  }, []);

  const handleViewModeToggle = () => {
    const next: ViewMode = viewMode === "details" ? "grid" : "details";
    setViewMode(next);
    saveLibraryViewMode(next);
  };

  const handleItemCountToggle = () => {
    const next = !showItemCount;
    setShowItemCount(next);
    saveShowItemCount(next).catch(console.error);
  };

  const scanRef = useRef(false);
  const scanAbortRef = useRef(false);
  // Bumped by every scan that starts. A scan only touches React state while it
  // is still the latest one: switching libraries mid-scan used to let the old
  // library's scan finish and render its entries in the new library (and the
  // new library's scan was skipped because one was already running).
  const scanGenRef = useRef(0);
  // Library id whose initial scan has finished in this mount. Until then the
  // rendered entries may not be that library's yet, so they can't be a baseline.
  const scannedLibRef = useRef<string | null>(null);

  // File changes made from here (move, rename, delete...) and the reconciling of a scan take turns,
  // and `count` tells a scan that its disk snapshot and baseline predate one of those changes.
  const fileChangesRef = useRef({ count: 0, tail: Promise.resolve() as Promise<unknown> });
  const takeFileTurn = useCallback(<T,>(run: () => Promise<T>): Promise<T> => {
    const turn = fileChangesRef.current.tail.then(run);
    fileChangesRef.current.tail = turn.catch(() => {});
    return turn;
  }, []);
  const changeFiles = useCallback(<T,>(change: () => Promise<T>): Promise<T> => takeFileTurn(async () => {
    try {
      return await change();
    } finally {
      fileChangesRef.current.count++;
    }
  }), [takeFileTurn]);

  // Shows a metadata change at once and saves it in the background: every save rewrites the whole
  // library, which takes a while in a big one. Saving takes its turn too, so a scan being reconciled
  // either reads it from disk or finds it in `unsavedPatchesRef`, and never puts the old value back.
  const unsavedPatchesRef = useRef(new Set<EntryPatches>());
  // Patches saved meanwhile, here or by other windows. The unsaved ones cover them, which is wrong for
  // those written later, so they are applied again (by write time) once everything here is saved.
  const changesDuringSaveRef = useRef<EntriesLibraryChange[]>([]);
  const withUnsaved = useCallback(
    (list: LibraryEntry[]) => [...unsavedPatchesRef.current].reduce(patchEntries, list),
    [],
  );
  const applyAndSave = useCallback(async (patches: EntryPatches, save: () => Promise<void>) => {
    setEntries((prev) => patchEntries(prev, patches));
    unsavedPatchesRef.current.add(patches);
    try {
      await takeFileTurn(save);
    } catch (err) {
      console.error("[library] could not save the change", err);
    } finally {
      unsavedPatchesRef.current.delete(patches);
      if (unsavedPatchesRef.current.size === 0) {
        const changes = changesDuringSaveRef.current;
        changesDuringSaveRef.current = [];
        setEntries((prev) => changes.reduce((list, c) => applyEntriesChange(list, c, null), prev));
      }
    }
  }, [takeFileTurn]);

  const activeLibIdRef = useRef(activeLibId);
  activeLibIdRef.current = activeLibId;

  // Open menus and dialogs hold copies of entries, paths included. They close when another window moves
  // or removes those files (`ids`) or the whole library (no `ids`), so they can't act on the wrong ones.
  const closeDialogs = useCallback((ids?: Set<string>) => {
    const isAffected = (targets: LibraryEntry[]) => !ids || targets.some((e) => ids.has(e.id));
    const keepList = (prev: LibraryEntry[] | null) => (prev && isAffected(prev) ? null : prev);
    setContextMenu((prev) => (prev && isAffected(prev.entries) ? null : prev));
    setTagEditorEntries(keepList);
    setMoveFolderTarget(keepList);
    setDeleteConfirmEntries(keepList);
    setRenameTarget((prev) => (prev && isAffected([prev]) ? null : prev));
    setResolveTarget((prev) => (prev && isAffected([prev.entry]) ? null : prev));
    if (ids) return;
    setTagManagerOpen(false);
    setAniListLinkFolder(null);
    setRemoveLibraryConfirm(false);
    setPurgeGhostsConfirm(false);
  }, []);

  // Changes saved by other windows. A scan in progress read its data before them, so they are kept
  // to be applied again over its result.
  const changesDuringScanRef = useRef<LibraryChange[]>([]);
  const applyChange = useCallback((change: LibraryChange) => {
    if (change.kind === "page") {
      const entry = entriesRef.current.find((e) => e.currentPath === change.path);
      if (entry) setPageMap((prev) => new Map(prev).set(entry.id, change.page));
      return;
    }
    if (change.kind !== "entries") return;
    setEntries((prev) => withUnsaved(applyEntriesChange(prev, change, activeLibIdRef.current)));
    if (change.libraryId !== activeLibIdRef.current) return;

    const { patches = [], added = [], removed = [] } = change;
    const moves = patches.filter(({ patch }) => patch.currentPath !== undefined);
    const movedIds = moves.flatMap(({ id, patch }) => (patch.id ? [id, patch.id] : [id]));
    const relocatedIds = [...movedIds, ...added.map((e) => e.id), ...removed];
    if (relocatedIds.length === 0) return;
    closeDialogs(new Set(relocatedIds));
    setNotFoundIds((prev) => withoutIds(prev, relocatedIds));
    setAmbiguousCandidates((prev) => withoutIds(prev, relocatedIds));
    for (const { id, patch } of patches) {
      if (!patch.id) continue;
      const newId = patch.id;
      setPageMap((prev) => (prev.has(id) ? withoutIds(new Map(prev).set(newId, prev.get(id)!), [id]) : prev));
    }
  }, [withUnsaved, closeDialogs]);
  const reapplyChanges = useCallback(
    () => changesDuringScanRef.current.forEach(applyChange),
    [applyChange],
  );

  // Libraries removed here whose removal still waits its turn to reach the disk.
  const removingLibIdsRef = useRef(new Set<string>());
  const reloadLibraries = useCallback(async (isImport: boolean) => {
    const stored = (await getLibraries()).filter((l) => !removingLibIdsRef.current.has(l.id));
    if (!stored.some((l) => l.id === activeLibIdRef.current)) {
      // A scan still running for the library that is gone is superseded.
      scanGenRef.current++;
      scanRef.current = false;
      setScanning(false);
      setActiveLibId(stored[0]?.id ?? null);
      setEntries([]);
      setNotFoundIds(new Set());
      setBgScanQueue([]);
      closeDialogs();
    }
    if (isImport) scannedLibRef.current = null;
    // A new object for the active library restarts its scan: only an import needs that.
    setLibraries((prev) => (isImport ? stored : stored.map((l) => prev.find((p) => p.id === l.id) ?? l)));
  }, [closeDialogs]);

  useEffect(() => onLibraryChange((change, isLocal) => {
    if (change.kind === "libraries" || change.kind === "imported") {
      reloadLibraries(change.kind === "imported").catch(console.error);
      return;
    }
    if (change.kind === "entries" && unsavedPatchesRef.current.size > 0) {
      changesDuringSaveRef.current.push({ ...change, added: [], removed: [] });
    }
    if (isLocal) return;
    if (scanRef.current) changesDuringScanRef.current.push(change);
    if (change.kind === "entries" && change.libraryId === activeLibIdRef.current) {
      const movesFiles = change.patches?.some(({ patch }) => patch.currentPath !== undefined);
      if (movesFiles || change.added?.length || change.removed?.length) fileChangesRef.current.count++;
    }
    applyChange(change);
  }), [applyChange, reloadLibraries]);

  // Phase B: scan the filesystem and reconcile it against a baseline set of
  // entries — relocations, new files, missing/ambiguous detection, sticky
  // metadata overlay and page-count queueing. `baseline` is the stored set on
  // the initial scan, or the live entries on a background re-scan when the user
  // returns to the library. Bails (leaving the rendered list untouched) if the
  // user opens a file mid-scan; the caller's finally clears the scan flags.
  // Returns false, having done nothing, when a file change (see changeFiles)
  // finished after `changeCount` was read: the scan has to be repeated.
  const reconcileScanned = useCallback(async (
    lib: Library,
    scanned: ScannedFile[],
    baseline: LibraryEntry[],
    allPageProgress: Map<string, number>,
    changeCount: number,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    // If the user opened a file while scan_library was running in Rust, drop
    // the results to avoid competing store writes with file loading. The scan
    // runs cleanly on the next library visit. Same if another scan superseded it.
    if (scanAbortRef.current || !isCurrent()) return true;
    if (fileChangesRef.current.count !== changeCount) return false;

    const scannedByPath = new Map(scanned.map((f) => [f.path, f]));
    const storedById = new Map(baseline.map((e) => [e.id, e]));

    const scannedPathsById = new Map<string, string[]>();
    for (const f of scanned) {
      const id = makeEntryId(f.filename, f.size_bytes);
      const paths = scannedPathsById.get(id);
      if (paths) paths.push(f.path);
      else scannedPathsById.set(id, [f.path]);
    }

    const newAmbiguous = new Map<string, string[]>();
    const relocations: EntryMove[] = [];
    // Copies: the metadata overlay below edits them, and a memoized row ignores edits to an object it already has.
    const updatedEntries = baseline.map((stored) => {
      const entry = { ...stored };
      if (scannedByPath.has(entry.currentPath)) return entry;
      const matches = scannedPathsById.get(entry.id) ?? [];
      if (matches.length === 1) {
        relocations.push({ id: entry.id, from: entry.currentPath, to: matches[0] });
        return { ...entry, currentPath: matches[0] };
      }
      if (matches.length > 1) newAmbiguous.set(entry.id, matches);
      return entry;
    });
    if (relocations.length > 0) await relocateEntries(lib.id, relocations);

    const now = Math.floor(Date.now() / 1000);
    const newEntries: LibraryEntry[] = [];
    for (const file of scanned) {
      const id = makeEntryId(file.filename, file.size_bytes);
      if (!storedById.has(id)) {
        newEntries.push({
          id,
          libraryId: lib.id,
          currentPath: file.path,
          filename: file.filename,
          sizeBytes: file.size_bytes,
          modifiedAt: file.modified_secs,
          autoTags: [],
          customTags: [],
          isFavorite: false,
          addedAt: now,
          readingState: "unread",
        });
      }
    }

    // Apply auto-parse to any entry that has no autoTags yet (new or pre-feature).
    const needsTagging = [...updatedEntries, ...newEntries].filter((e) => e.autoTags.length === 0);
    for (const entry of needsTagging) {
      entry.autoTags = parseAutoTags(entry.filename);
    }

    const allEntries = [...updatedEntries, ...newEntries];

    // Sticky user metadata (tags/favorite/rating/readingState), keyed by entry
    // id and independent of the library. Overlay saved meta onto the entries so
    // it survives delete + re-add; entries with no saved meta backfill it from
    // their current values (first scan / pre-feature data), so nothing existing
    // is wiped. Runs before the upsert below so restored values get persisted
    // into the library blob.
    const metaMap = await getEntryMetaMap();
    const metaBackfill: { id: string; meta: EntryMeta }[] = [];
    for (const entry of allEntries) {
      const meta = metaMap.get(entry.id);
      if (meta) {
        entry.customTags = meta.customTags ?? [];
        entry.isFavorite = meta.isFavorite ?? false;
        entry.rating = meta.rating;
        entry.readingState = meta.readingState ?? "unread";
      } else {
        metaBackfill.push({
          id: entry.id,
          meta: {
            customTags: entry.customTags,
            isFavorite: entry.isFavorite,
            rating: entry.rating,
            readingState: entry.readingState,
          },
        });
      }
    }
    await backfillEntryMeta(metaBackfill);

    const autoTagPatches = needsTagging
      .filter((e) => storedById.has(e.id) && e.autoTags.length > 0)
      .map((e) => ({ id: e.id, patch: { autoTags: e.autoTags } }));
    await applyEntryChanges(lib.id, autoTagPatches, newEntries);
    const pageProgress = relocations.length > 0 ? await getAllPageProgress() : allPageProgress;

    // Mark entries absent from the scan as missing — scan_library does a full
    // recursive walk so any path not found is gone from the library root.
    // Ambiguous entries are excluded: they have candidates, just unresolved.
    const missing = new Set<string>();
    for (const entry of allEntries) {
      if (!scannedByPath.has(entry.currentPath) && !newAmbiguous.has(entry.id)) {
        missing.add(entry.id);
      }
    }

    // The disk writes above stay valid for `lib`; only the UI belongs to the latest scan.
    if (!isCurrent()) return true;
    setAmbiguousCandidates(newAmbiguous);
    setEntries(withUnsaved(allEntries));
    setNotFoundIds(missing);

    const toCount = allEntries.filter((e) => e.totalPages === undefined && !missing.has(e.id));
    setBgScanQueue(toCount);

    for (const change of changesDuringScanRef.current) {
      if (change.kind === "page") pageProgress.set(change.path, change.page);
    }
    const toRead = allEntries.filter(
      (e) => (e.totalPages ?? 0) > 0 && e.readingState !== "unread"
    );
    if (toRead.length > 0) {
      const pMap = new Map<string, number>();
      for (const entry of toRead) {
        const page = pageProgress.get(entry.currentPath) ?? 0;
        if (page > 0) pMap.set(entry.id, page);
      }
      setPageMap(pMap);
    }
    reapplyChanges();
    return true;
  }, [withUnsaved, reapplyChanges]);

  const reconcileScan = useCallback(async (
    lib: Library,
    baseline: LibraryEntry[],
    allPageProgress: Map<string, number>,
    changeCount: number,
    isCurrent: () => boolean,
  ) => {
    setScanning(true);
    for (;;) {
      const scanned = await invoke<ScannedFile[]>("scan_library", { root: lib.rootPath });
      const done = await takeFileTurn(() =>
        reconcileScanned(lib, scanned, baseline, allPageProgress, changeCount, isCurrent));
      if (done) return;
      changeCount = fileChangesRef.current.count;
      changesDuringScanRef.current = [];
      [baseline, allPageProgress] = await Promise.all([getEntries(lib.id), getAllPageProgress()]);
    }
  }, [takeFileTurn, reconcileScanned]);

  // Initial scan on mount / library switch: Phase A renders stored entries +
  // reading progress immediately (interactive in <100ms), then Phase B
  // reconciles against the filesystem in the background.
  useEffect(() => {
    if (!activeLib) return;
    // Always runs on a library switch, superseding any scan still in flight.
    const gen = ++scanGenRef.current;
    const isCurrent = () => scanGenRef.current === gen;
    scanRef.current = true;
    changesDuringScanRef.current = [];
    const lib = activeLib;

    (async () => {
      // Reset abort flag at the start of each scan cycle so a previous
      // handleOpen call doesn't cancel this fresh scan.
      scanAbortRef.current = false;
      const changeCount = fileChangesRef.current.count;
      try {
        const [stored, allPageProgress] = await Promise.all([
          getEntries(lib.id),
          getAllPageProgress(),
        ]);
        if (!isCurrent()) return;
        setEntries(withUnsaved(stored));
        const initialToRead = stored.filter((e) => (e.totalPages ?? 0) > 0 && e.readingState !== "unread");
        if (initialToRead.length > 0) {
          const pMap = new Map<string, number>();
          for (const entry of initialToRead) {
            const page = allPageProgress.get(entry.currentPath) ?? 0;
            if (page > 0) pMap.set(entry.id, page);
          }
          setPageMap(pMap);
        }
        reapplyChanges();

        // Skip the filesystem scan if the user already opened a file during Phase A.
        if (scanAbortRef.current) return;
        await reconcileScan(lib, stored, allPageProgress, changeCount, isCurrent);
        if (isCurrent()) scannedLibRef.current = lib.id;
      } finally {
        if (isCurrent()) {
          setScanning(false);
          scanRef.current = false;
        }
      }
    })();
  }, [activeLib, reconcileScan, withUnsaved, reapplyChanges]);

  // Returning to the library (active flips false→true): re-reconcile against
  // disk in the background so files added or moved while away show up, without
  // clearing the already-rendered list. A scan in flight is left alone, unless
  // opening a file aborted it: its results will be dropped, so it is superseded.
  useEffect(() => {
    if (!active || !activeLib) return;
    if (scanRef.current && !scanAbortRef.current) return;
    const gen = ++scanGenRef.current;
    const isCurrent = () => scanGenRef.current === gen;
    scanRef.current = true;
    changesDuringScanRef.current = [];
    const lib = activeLib;

    (async () => {
      scanAbortRef.current = false;
      const changeCount = fileChangesRef.current.count;
      try {
        const [allPageProgress, stored] = await Promise.all([getAllPageProgress(), getEntries(lib.id)]);
        if (scanAbortRef.current || !isCurrent()) return;
        // Files read by Ctrl+Arrow only updated the store; pick up their open time and page count (reading state comes back through the entry meta overlay).
        const storedById = new Map(stored.map((e) => [e.id, e]));
        const live = scannedLibRef.current === lib.id ? entriesRef.current : stored;
        const baseline = live.map((e) => {
          const s = storedById.get(e.id);
          if (!s) return e;
          return {
            ...e,
            lastOpenedAt: Math.max(e.lastOpenedAt ?? 0, s.lastOpenedAt ?? 0) || undefined,
            totalPages: s.totalPages ?? e.totalPages,
          };
        });
        await reconcileScan(lib, baseline, allPageProgress, changeCount, isCurrent);
      } finally {
        if (isCurrent()) {
          setScanning(false);
          scanRef.current = false;
        }
      }
    })();
  }, [active, activeLib, reconcileScan]);

  // Re-read on every return to the library: a backup import (SettingsModal) can replace the links.
  useEffect(() => {
    if (active) getSeriesLinks().then(setSeriesLinks).catch(console.error);
  }, [active]);

  const handleSaveSeriesLink = useCallback(async (folderName: string, link: SeriesLink | undefined) => {
    await setSeriesLink(folderName, link);
    setSeriesLinks((prev) => {
      const next = { ...prev };
      if (link) next[folderName] = link;
      else delete next[folderName];
      return next;
    });
    setAniListLinkFolder(null);
  }, []);

  // Linked folders open the series panel; unlinked ones the link search.
  const handleOpenAniList = useCallback((entry: LibraryEntry) => {
    const folderName = seriesFolderName(entry.currentPath);
    if (seriesLinksRef.current[folderName]) setAniListPanelFolder(folderName);
    else setAniListLinkFolder(folderName);
    setContextMenu(null);
  }, []);

  const handleSeriesLinkRefreshed = useCallback((folderName: string, link: SeriesLink) => {
    setSeriesLinks((prev) => ({ ...prev, [folderName]: link }));
  }, []);

  const handleAddLibrary = async () => {
    const folder = await open({ directory: true, multiple: false });
    if (!folder || typeof folder !== "string") return;
    const name = basename(folder);
    const lib = await addLibrary(name, folder);
    setLibraries((prev) => [...prev.filter((l) => l.id !== lib.id), lib]);
    setActiveLibId(lib.id);
    setEntries([]);
  };

  const handleToggleFavorite = useCallback((entry: LibraryEntry) => {
    const isFavorite = !entry.isFavorite;
    applyAndSave(new Map([[entry.id, { isFavorite }]]), () => setFavorite(entry.id, entry.libraryId, isFavorite));
  }, [applyAndSave]);

  const handleOpen = useCallback((entry: LibraryEntry) => {
    scanAbortRef.current = true;
    const now = Math.floor(Date.now() / 1000);
    const isCompleted = entry.readingState === "completed";
    const onComplete = isCompleted
      ? undefined
      : () => {
          applyAndSave(
            new Map([[entry.id, { readingState: "completed" }]]),
            () => setReadingState(entry.id, entry.libraryId, "completed"),
          );
          syncCompletedEntries([entry]).catch(console.error);
        };
    const onPagesLoaded = (total: number) => {
      setTotalPages(entry.id, entry.libraryId, total).catch(console.error);
      setEntries((prev) =>
        prev.map((e) => e.id === entry.id ? { ...e, totalPages: total } : e)
      );
    };
    // Open the file immediately — store writes are fire-and-forget so they don't
    // block the reader from opening while a background scan may be active.
    onOpenRef.current(entry.currentPath, onComplete, onPagesLoaded, entry.libraryId);
    applyAndSave(
      new Map([[entry.id, { lastOpenedAt: now, ...(isCompleted ? {} : { readingState: "in_progress" }) }]]),
      () => markOpened(entry, now),
    );
  }, [applyAndSave]);

  const handleItemClick = useCallback((entry: LibraryEntry, e: MouseEvent) => {
    if (e.ctrlKey && e.shiftKey) {
      const last = lastCtrlSelectedIdRef.current;
      const sortedList = sortedRef.current;
      const startIdx = sortedList.findIndex((s) => s.id === last);
      if (startIdx === -1 || !last || !selectedIdsRef.current.has(last)) {
        setSelectedIds((prev) => new Set([...prev, entry.id]));
        lastCtrlSelectedIdRef.current = entry.id;
        return;
      }
      const endIdx = sortedList.findIndex((s) => s.id === entry.id);
      if (endIdx === -1) return;
      const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
      const rangeIds = sortedList.slice(lo, hi + 1).map((s) => s.id);
      setSelectedIds((prev) => new Set([...prev, ...rangeIds]));
    } else if (e.ctrlKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(entry.id)) next.delete(entry.id);
        else next.add(entry.id);
        return next;
      });
      lastCtrlSelectedIdRef.current = entry.id;
    } else {
      setSelectedIds(new Set());
    }
  }, []);

  const handleContextMenu = useCallback((entry: LibraryEntry, x: number, y: number) => {
    const ids = selectedIdsRef.current;
    if (ids.has(entry.id) && ids.size > 1) {
      const menuEntries = entriesRef.current.filter((e) => ids.has(e.id));
      setContextMenu({ x, y, entries: menuEntries });
    } else {
      setSelectedIds(new Set());
      setContextMenu({ x, y, entries: [entry] });
    }
  }, []);

  const applyReadingState = useCallback((targetEntries: LibraryEntry[], state: ReadingState) => {
    setContextMenu(null);
    if (targetEntries.length === 0) return;
    const ids = targetEntries.map((e) => e.id);
    applyAndSave(
      new Map(ids.map((id) => [id, { readingState: state }])),
      () => batchSetReadingState(targetEntries[0].libraryId, ids, state),
    );
  }, [applyAndSave]);

  const handleResetProgress = useCallback((targetEntries: LibraryEntry[]) => {
    applyReadingState(targetEntries, "unread");
  }, [applyReadingState]);

  const handleMarkAsRead = useCallback((targetEntries: LibraryEntry[]) => {
    applyReadingState(targetEntries, "completed");
    syncCompletedEntries(targetEntries.filter((e) => e.readingState !== "completed")).catch(console.error);
  }, [applyReadingState]);

  const handleCopyFilename = useCallback((targetEntries: LibraryEntry[]) => {
    const text = targetEntries.map((e) => e.filename).join("\n");
    navigator.clipboard.writeText(text).catch(console.error);
    setContextMenu(null);
  }, []);

  const handleRate = useCallback((entry: LibraryEntry, rating: number | undefined) => {
    applyAndSave(new Map([[entry.id, { rating }]]), () => setRating(entry.id, entry.libraryId, rating));
  }, [applyAndSave]);

  const handleMoveToFolder = useCallback((targetEntries: LibraryEntry[], targetFolder: string): Promise<MoveResult> => changeFiles(async () => {
    if (!activeLib) return { conflicts: [], failed: targetEntries };
    // Same separators as scan_library's paths, so the next scan recognizes the moved files.
    const sep = activeLib.rootPath.includes("\\") ? "\\" : "/";
    const subfolders = targetFolder === "/" ? [] : targetFolder.split("/");
    const destDir = [activeLib.rootPath.replace(/[\\/]+$/, ""), ...subfolders].join(sep);

    if (targetFolder !== "/") {
      await mkdir(destDir, { recursive: true });
    }

    const moves: EntryMove[] = [];
    const conflicts: LibraryEntry[] = [];
    const failed: LibraryEntry[] = [];
    for (const entry of targetEntries) {
      const newPath = `${destDir}${sep}${entry.filename}`;
      if (normalizePath(entry.currentPath) === normalizePath(newPath)) continue;
      try {
        // rename() silently replaces an existing destination file.
        if (await exists(newPath)) {
          conflicts.push(entry);
          continue;
        }
        await rename(entry.currentPath, newPath);
      } catch (err) {
        console.error("[move]", err);
        failed.push(entry);
        continue;
      }
      moves.push({ id: entry.id, from: entry.currentPath, to: newPath });
    }
    await relocateEntries(activeLib.id, moves, { overwriteProgress: true });
    const movedPaths = new Map(moves.map(({ id, to }) => [id, to]));

    setEntries((prev) =>
      prev.map((e) => movedPaths.has(e.id) ? { ...e, currentPath: movedPaths.get(e.id)! } : e)
    );
    const unmoved = [...conflicts, ...failed];
    // Stays closed if it was closed meanwhile (see closeDialogs).
    setMoveFolderTarget((prev) => (prev && unmoved.length > 0 ? unmoved : null));
    return { conflicts, failed };
  }), [activeLib, changeFiles]);

  // Renames the file on disk and migrates every id-/path-keyed record, since the
  // entry id is derived from the filename ({filename}::{sizeBytes}). Returns
  // false (without renaming) when a file already exists at the destination, so
  // the modal can stay open for the user to choose another name.
  const handleRename = useCallback((entry: LibraryEntry, newFilename: string): Promise<boolean> => changeFiles(async () => {
    if (newFilename === entry.filename) { setRenameTarget(null); return true; }

    // Preserve the original directory and path separator, swapping only the
    // basename. Keeping the separator style avoids a needless relocation on the
    // next scan (which compares against the OS-native path from scan_library).
    const sep = Math.max(entry.currentPath.lastIndexOf("/"), entry.currentPath.lastIndexOf("\\"));
    const newPath = entry.currentPath.slice(0, sep + 1) + newFilename;

    if (await exists(newPath)) return false;
    await rename(entry.currentPath, newPath);

    const oldId = entry.id;
    const newId = makeEntryId(newFilename, entry.sizeBytes);
    const renamed = {
      id: newId,
      filename: newFilename,
      currentPath: newPath,
      autoTags: parseAutoTags(newFilename),
    };

    await renameEntry(oldId, entry.libraryId, renamed);
    await renameEntryMeta(oldId, newId);
    await migrateReadingProgress([{ from: entry.currentPath, to: newPath }], { overwriteProgress: true });
    await clearThumbnailDiskCache([oldId]);

    setEntries((prev) => prev.map((e) => e.id === oldId ? { ...e, ...renamed } : e));
    setSelectedIds((prev) => {
      if (!prev.has(oldId)) return prev;
      const next = new Set(prev);
      next.delete(oldId);
      next.add(newId);
      return next;
    });
    setPageMap((prev) => {
      if (!prev.has(oldId)) return prev;
      const next = new Map(prev);
      next.set(newId, next.get(oldId)!);
      next.delete(oldId);
      return next;
    });
    setNotFoundIds((prev) => {
      if (!prev.has(oldId)) return prev;
      const next = new Set(prev);
      next.delete(oldId);
      return next;
    });
    setAmbiguousCandidates((prev) => {
      if (!prev.has(oldId)) return prev;
      const next = new Map(prev);
      next.delete(oldId);
      return next;
    });
    setRenameTarget(null);
    return true;
  }), [changeFiles]);

  const handleDeleteEntries = useCallback((targetEntries: LibraryEntry[]) => changeFiles(async () => {
    for (const entry of targetEntries) {
      await invoke("trash_file", { path: entry.currentPath });
      await removeEntry(entry.id, entry.libraryId);
    }
    const deletedIds = new Set(targetEntries.map((e) => e.id));
    setEntries((prev) => prev.filter((e) => !deletedIds.has(e.id)));
    setSelectedIds((prev) => {
      if ([...prev].some((id) => deletedIds.has(id))) {
        const next = new Set(prev);
        for (const id of deletedIds) next.delete(id);
        return next;
      }
      return prev;
    });
    setDeleteConfirmEntries(null);
  }), [changeFiles]);

  const handlePurgeGhosts = useCallback((ghostEntries: LibraryEntry[]) => changeFiles(async () => {
    for (const entry of ghostEntries) {
      await removeEntry(entry.id, entry.libraryId);
    }
    const purgedIds = new Set(ghostEntries.map((e) => e.id));
    setEntries((prev) => prev.filter((e) => !purgedIds.has(e.id)));
    setNotFoundIds((prev) => {
      const next = new Set(prev);
      for (const id of purgedIds) next.delete(id);
      return next;
    });
    setSelectedIds((prev) => {
      if ([...prev].some((id) => purgedIds.has(id))) {
        const next = new Set(prev);
        for (const id of purgedIds) next.delete(id);
        return next;
      }
      return prev;
    });
    setPurgeGhostsConfirm(false);
  }), [changeFiles]);

  // Persist a batch of per-entry customTags updates. Shared by the per-entry TagEditor and the
  // library-wide TagManager (rename/recolor/delete).
  const persistCustomTagUpdates = useCallback(async (updates: TagUpdate[]) => {
    if (updates.length === 0) return;
    const firstEntry = entriesRef.current.find((e) => e.id === updates[0].id);
    if (!firstEntry) return;
    await applyAndSave(
      new Map(updates.map((u) => [u.id, (e: LibraryEntry) => ({ customTags: mergeTags(u, e.customTags) })])),
      () => batchUpdateCustomTags(firstEntry.libraryId, updates),
    );
  }, [applyAndSave]);

  const handleTagSave = useCallback(async (updates: TagUpdate[]) => {
    await persistCustomTagUpdates(updates);
  }, [persistCustomTagUpdates]);

  const handleRecordRecentTags = useCallback(async (values: string[]) => {
    await pushRecentTags(values);
    setRecentTags(await getRecentTags());
  }, []);

  // Rename a custom tag across the whole library. If an entry already carries
  // the destination value, the rename merges (dedupe, keeping first occurrence).
  const handleRenameTag = useCallback(async (from: string, to: string) => {
    const updates = entriesRef.current
      .filter((e) => e.customTags.some((t) => t.value === from))
      .map((e) => {
        const renamed = e.customTags.map((t) => t.value === from ? { ...t, value: to } : t);
        const seen = new Set<string>();
        const tags: Tag[] = [];
        for (const t of renamed) {
          if (!seen.has(t.value)) { seen.add(t.value); tags.push(t); }
        }
        return { id: e.id, before: e.customTags, after: tags };
      });
    // The filter follows in the same render, or the list would empty (and drop the selection) until the save ends.
    const saved = persistCustomTagUpdates(updates);
    setSelectedTags((prev) => {
      if (!prev.has(from)) return prev;
      const next = new Set(prev);
      next.delete(from);
      next.add(to);
      return next;
    });
    await saved;
    // Drop the stale old value from recents and surface the new one in its place.
    await removeRecentTags([from]);
    await handleRecordRecentTags([to]);
  }, [persistCustomTagUpdates, handleRecordRecentTags]);

  // Set the same color on a custom tag across every entry that carries it.
  const handleRecolorTag = useCallback(async (value: string, color: string | undefined) => {
    const updates = entriesRef.current
      .filter((e) => e.customTags.some((t) => t.value === value))
      .map((e) => ({
        id: e.id,
        before: e.customTags,
        after: e.customTags.map((t) => t.value === value ? { ...t, color } : t),
      }));
    await persistCustomTagUpdates(updates);
  }, [persistCustomTagUpdates]);

  // Remove a custom tag from every entry in the library.
  const handleDeleteTag = useCallback(async (value: string) => {
    const updates = entriesRef.current
      .filter((e) => e.customTags.some((t) => t.value === value))
      .map((e) => ({ id: e.id, before: e.customTags, after: e.customTags.filter((t) => t.value !== value) }));
    const saved = persistCustomTagUpdates(updates);
    setSelectedTags((prev) => {
      if (!prev.has(value)) return prev;
      const next = new Set(prev);
      next.delete(value);
      return next;
    });
    await saved;
    // A deleted tag shouldn't keep surfacing in the recents quick-pick.
    await removeRecentTags([value]);
    setRecentTags(await getRecentTags());
  }, [persistCustomTagUpdates]);

  const handleResolveLocation = useCallback((entry: LibraryEntry, chosenPath: string) => changeFiles(async () => {
    await relocateEntries(entry.libraryId, [{ id: entry.id, from: entry.currentPath, to: chosenPath }]);
    setAmbiguousCandidates((prev) => {
      const next = new Map(prev);
      next.delete(entry.id);
      return next;
    });
    setNotFoundIds((prev) => {
      const next = new Set(prev);
      next.delete(entry.id);
      return next;
    });
    setEntries((prev) =>
      prev.map((e) => e.id === entry.id ? { ...e, currentPath: chosenPath } : e)
    );
    setResolveTarget(null);
  }), [changeFiles]);

  // Ambiguous entries still point at their old, missing path, so they can't be opened either.
  const presentEntries = useMemo(
    () => entries.filter((e) => !notFoundIds.has(e.id) && !ambiguousCandidates.has(e.id)),
    [entries, notFoundIds, ambiguousCandidates],
  );
  const libraryTarget = useMemo(() => pickContinueTarget(presentEntries), [presentEntries]);
  const isUntrackedStart = libraryTarget?.mode === "start"
    && !seriesLinks[seriesFolderName(libraryTarget.entry.currentPath)];
  const continueTarget = isUntrackedStart ? null : libraryTarget;
  const panelSeriesEntries = useMemo(
    () => aniListPanelFolder === null
      ? []
      : presentEntries.filter((e) => seriesFolderName(e.currentPath) === aniListPanelFolder),
    [presentEntries, aniListPanelFolder],
  );
  const panelContinueTarget = useMemo(() => pickContinueTarget(panelSeriesEntries), [panelSeriesEntries]);

  const [lastPanelFolder, setLastPanelFolder] = useState<string | null>(null);
  if (aniListPanelFolder !== null && aniListPanelFolder !== lastPanelFolder) setLastPanelFolder(aniListPanelFolder);

  const toolbarAniListFolder = useMemo(() => {
    if (selectedIds.size > 0) {
      const folders = new Set(
        entries.filter((e) => selectedIds.has(e.id)).map((e) => seriesFolderName(e.currentPath)),
      );
      return folders.size === 1 ? [...folders][0] : null;
    }
    if (aniListPanelFolder !== null) return aniListPanelFolder;
    if (
      lastPanelFolder !== null
      && seriesLinks[lastPanelFolder]
      && presentEntries.some((e) => seriesFolderName(e.currentPath) === lastPanelFolder)
    ) return lastPanelFolder;
    return libraryTarget ? seriesFolderName(libraryTarget.entry.currentPath) : null;
  }, [selectedIds, entries, aniListPanelFolder, lastPanelFolder, seriesLinks, presentEntries, libraryTarget]);

  const handleToolbarAniList = useCallback(() => {
    if (toolbarAniListFolder === null) return;
    if (aniListPanelFolder === toolbarAniListFolder) setAniListPanelFolder(null);
    else if (seriesLinks[toolbarAniListFolder]) setAniListPanelFolder(toolbarAniListFolder);
    else setAniListLinkFolder(toolbarAniListFolder);
  }, [toolbarAniListFolder, aniListPanelFolder, seriesLinks]);

  // Read by the key listener below without re-subscribing it.
  const keyStateRef = useRef({ active, hasSelection: false, panelOpen: false, continueTarget, open: handleOpen });
  useEffect(() => {
    keyStateRef.current = {
      active,
      hasSelection: selectedIds.size > 0,
      panelOpen: aniListPanelFolder !== null,
      continueTarget,
      open: handleOpen,
    };
  }, [active, selectedIds, aniListPanelFolder, continueTarget, handleOpen]);

  // Escape clears the selection first, then closes the AniList sidebar (runs regardless of contextMenu so
  // Escape covers both). While a reader covers the library, its Escape only clears the selection: `active`
  // still reads false while the Escape that closes the reader propagates here.
  // Enter with nothing selected opens the Continue target, unless focus is on a control or an overlay is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { active: isActive, hasSelection, panelOpen, continueTarget: target, open } = keyStateRef.current;
      if (e.key === "Escape") {
        if (hasSelection || !isActive) setSelectedIds(new Set());
        else if (panelOpen) setAniListPanelFolder(null);
        return;
      }
      if (e.key !== "Enter" || e.repeat || !isActive || hasSelection || !target) return;
      if (e.target instanceof Element && e.target.closest(KEY_TARGET_CONTROLS)) return;
      if (document.querySelector(OPEN_OVERLAY_SELECTOR)) return;
      e.preventDefault();
      open(target.entry);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    sessionSelectedTags = selectedTags;
  }, [selectedTags]);

  useEffect(() => {
    if (activeLibId) saveLastLibraryId(activeLibId).catch(console.error);
  }, [activeLibId]);

  useEffect(() => {
    if (!activeLibId) {
      setSelectedFolders(new Map());
      return;
    }
    folderFilterLoadedForLibRef.current = null;
    getSavedFolderFilter(activeLibId).then((saved) => {
      setSelectedFolders(saved);
      folderFilterLoadedForLibRef.current = activeLibId;
    });
  }, [activeLibId]);

  useEffect(() => {
    if (!activeLibId || folderFilterLoadedForLibRef.current !== activeLibId) return;
    saveFolderFilter(activeLibId, selectedFolders).catch(console.error);
  }, [selectedFolders, activeLibId]);

  useEffect(() => {
    if (!activeLibId) {
      setShowFavoritesOnly(false);
      return;
    }
    favoritesFilterLoadedForLibRef.current = null;
    getFavoritesFilter(activeLibId).then((saved) => {
      setShowFavoritesOnly(saved);
      favoritesFilterLoadedForLibRef.current = activeLibId;
    });
  }, [activeLibId]);

  useEffect(() => {
    if (!activeLibId || favoritesFilterLoadedForLibRef.current !== activeLibId) return;
    saveFavoritesFilter(activeLibId, showFavoritesOnly).catch(console.error);
  }, [showFavoritesOnly, activeLibId]);

  // The AniList series sidebar is remembered per library (open + which series).
  useEffect(() => {
    aniListPanelLoadedForLibRef.current = null;
    if (!activeLibId) {
      setAniListPanelFolder(null);
      return;
    }
    getAniListPanelFolder(activeLibId).then((saved) => {
      setAniListPanelFolder(saved);
      aniListPanelLoadedForLibRef.current = activeLibId;
    }).catch(console.error);
  }, [activeLibId]);

  useEffect(() => {
    if (!activeLibId || aniListPanelLoadedForLibRef.current !== activeLibId) return;
    saveAniListPanelFolder(activeLibId, aniListPanelFolder).catch(console.error);
  }, [aniListPanelFolder, activeLibId]);

  const openRemoveLibraryConfirm = useCallback(async () => {
    setKeepDataOnRemove(await getKeepDataOnRemove());
    setRemoveLibraryConfirm(true);
  }, []);

  const handleRemoveLibrary = useCallback(async () => {
    if (!activeLib) return;
    const removedId = activeLib.id;
    const remaining = libraries.filter((l) => l.id !== removedId);

    removingLibIdsRef.current.add(removedId);
    // A scan still running for it is superseded, so it no longer clears its own flags.
    scanGenRef.current++;
    scanRef.current = false;
    setScanning(false);
    setLibraries(remaining);
    setActiveLibId(remaining.length > 0 ? remaining[0].id : null);
    setEntries([]);
    setNotFoundIds(new Set());

    await takeFileTurn(async () => {
      // When "forget" is selected, drop the sticky metadata for files that were
      // only in this library (keep it for files still present in another library).
      if (!keepDataOnRemove) {
        const removedEntries = await getEntries(removedId);
        const idsInOtherLibs = new Set<string>();
        for (const lib of await getLibraries()) {
          if (lib.id === removedId) continue;
          for (const e of await getEntries(lib.id)) idsInOtherLibs.add(e.id);
        }
        const toForget = removedEntries
          .map((e) => e.id)
          .filter((id) => !idsInOtherLibs.has(id));
        await deleteEntryMeta(toForget);
      }
      await removeLibrary(removedId);
    }).finally(() => removingLibIdsRef.current.delete(removedId));
  }, [activeLib, libraries, keepDataOnRemove, takeFileTurn]);

  // Background page-count scan: counts entries without totalPages one at a time and saves the
  // results in batches, since every save rewrites the whole library.
  useEffect(() => {
    if (bgScanQueue.length === 0) return;
    let cancelled = false;
    const { libraryId } = bgScanQueue[0];
    let counts = new Map<string, number>();
    let lastFlush = Date.now();

    const flush = async () => {
      const batch = counts;
      counts = new Map();
      lastFlush = Date.now();
      if (batch.size === 0) return;
      await applyEntryChanges(libraryId, [...batch].map(([id, totalPages]) => ({ id, patch: { totalPages } })));
      setEntries((prev) =>
        prev.map((e) => batch.has(e.id) ? { ...e, totalPages: batch.get(e.id) } : e)
      );
    };

    (async () => {
      for (const entry of bgScanQueue) {
        if (cancelled) break;
        try {
          const count = await countPages(entry);
          if (count !== null) counts.set(entry.id, count);
        } catch {
          // skip entries that fail (not found, unsupported, etc.)
        }
        if (Date.now() - lastFlush >= PAGE_COUNT_FLUSH_MS) await flush().catch(console.error);
      }
      await flush().catch(console.error);
    })();

    return () => { cancelled = true; };
  }, [bgScanQueue]);

  const handleRefreshMetadata = useCallback(() => changeFiles(async () => {
    if (!activeLibId) return;
    setBgScanQueue([]);
    await clearAllTotalPages(activeLibId);
    const ids = entriesRef.current.map((e) => e.id);
    await clearThumbnailDiskCache(ids);
    const cleared = entriesRef.current.map((e) => ({ ...e, totalPages: undefined as number | undefined }));
    setEntries(cleared);
    setBgScanQueue(cleared.filter((e) => !notFoundIdsRef.current.has(e.id)));
  }), [activeLibId, changeFiles]);

  // Runs once per request: handleRefreshMetadata changes on every library switch.
  const handledRefreshRef = useRef(0);
  useEffect(() => {
    if (!activeLibId || refreshTrigger === handledRefreshRef.current) return;
    handledRefreshRef.current = refreshTrigger;
    handleRefreshMetadata();
  }, [activeLibId, refreshTrigger, handleRefreshMetadata]);

  const handleSortClick = (field: SortField) => {
    if (sortField === field) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSortField(field); setSortDir(field === "lastOpened" || field === "pages" ? "desc" : "asc"); }
  };

  const sortIndicator = (field: SortField) =>
    sortField !== field ? null : (sortDir === "asc" ? " ↑" : " ↓");

  const visibleEntries = useMemo(
    () => (showMissingFiles ? entries : entries.filter((e) => !notFoundIds.has(e.id))),
    [entries, notFoundIds, showMissingFiles],
  );

  // All tags across the library with their entry counts.
  const allTags = useMemo(() => {
    const map = new Map<string, { tag: Tag; count: number }>();
    for (const entry of visibleEntries) {
      for (const tag of [...entry.autoTags, ...entry.customTags]) {
        const existing = map.get(tag.value);
        if (existing) {
          existing.count++;
          if (!existing.tag.color && tag.color) existing.tag = { ...tag };
        } else {
          map.set(tag.value, { tag: { ...tag }, count: 1 });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      const aSelected = selectedTags.has(a.tag.value);
      const bSelected = selectedTags.has(b.tag.value);
      if (aSelected !== bSelected) return aSelected ? -1 : 1;
      return b.count - a.count;
    });
  }, [visibleEntries, selectedTags]);

  const allTagValues = useMemo(() => allTags.map(({ tag }) => tag.value), [allTags]);

  const allFolders = useMemo(() => {
    const rootPath = activeLib?.rootPath ?? "";
    const set = new Set<string>();
    for (const entry of visibleEntries) {
      set.add(getRelativeFolder(entry.currentPath, rootPath));
    }
    return Array.from(set).sort((a, b) => {
      if (a === "/") return -1;
      if (b === "/") return 1;
      return compareText(a, b);
    });
  }, [visibleEntries, activeLib]);

  // When the favorites filter is active and favorites are set to ignore folders
  // (toggle off), skip the folder filter so favorites from every folder show.
  const applyFolderFilter = !(showFavoritesOnly && !favoritesRespectFolders);

  const searchQuery = search.trim().toLowerCase();
  const hasActiveFilters = showFavoritesOnly || selectedTags.size > 0 || selectedFolders.size > 0;
  const bypassFilters = searchAllLibrary && searchQuery !== "";
  const searchMatches = useMemo(
    () => searchQuery === ""
      ? visibleEntries
      : visibleEntries.filter((e) => e.filename.toLowerCase().includes(searchQuery)),
    [visibleEntries, searchQuery],
  );

  const rootPath = activeLib?.rootPath ?? "";
  const filtered = useMemo(() => bypassFilters ? searchMatches : searchMatches.filter((e) => {
    if (showFavoritesOnly && !e.isFavorite) return false;
    if (selectedTags.size > 0) {
      const vals = new Set([...e.autoTags, ...e.customTags].map((t) => t.value));
      for (const tag of selectedTags) {
        if (!vals.has(tag)) return false;
      }
    }
    if (applyFolderFilter && selectedFolders.size > 0) {
      const entryFolder = getRelativeFolder(e.currentPath, rootPath);
      const matches = [...selectedFolders.entries()].some(([folder, mode]) => {
        if (mode === "full") {
          if (folder === "/") return true;
          return entryFolder === folder || entryFolder.startsWith(folder + "/");
        }
        return entryFolder === folder;
      });
      if (!matches) return false;
    }
    return true;
  }), [searchMatches, bypassFilters, showFavoritesOnly, selectedTags, applyFolderFilter, selectedFolders, rootPath]);

  const hiddenMatchCount = searchMatches.length - filtered.length;

  // Bulk actions (delete, move, tags) run on the whole selection, so it never holds entries that aren't listed.
  if (selectedIds.size > 0) {
    const listedIds = new Set(filtered.map((e) => e.id));
    const stillListed = [...selectedIds].filter((id) => listedIds.has(id));
    if (stillListed.length < selectedIds.size) setSelectedIds(new Set(stillListed));
  }

  // Clearing the text ends the "whole library" bypass, so the filters come back as they were.
  const handleSearchChange = (value: string) => {
    setSearch(value);
    if (value.trim() === "") setSearchAllLibrary(false);
  };

  const filteredGhosts = filtered.filter((e) => notFoundIds.has(e.id));

  const sorted = useMemo(() => [...filtered].sort((a, b) => {
    let cmp = 0;
    switch (sortField) {
      case "name":   cmp = compareNatural(a.filename, b.filename); break;
      case "size":   cmp = a.sizeBytes - b.sizeBytes; break;
      case "date":   cmp = a.modifiedAt - b.modifiedAt; break;
      case "folder": cmp = compareText(dirname(a.currentPath), dirname(b.currentPath)); break;
      case "lastOpened": cmp = (a.lastOpenedAt ?? 0) - (b.lastOpenedAt ?? 0); break;
      case "pages":      cmp = (a.totalPages ?? 0) - (b.totalPages ?? 0); break;
    }
    return sortDir === "asc" ? cmp : -cmp;
  }), [filtered, sortField, sortDir]);

  // Keep ref in sync for range-selection inside handleItemClick.
  sortedRef.current = sorted;

  // Restore the saved scroll position once the list is tall enough to scroll
  // (one-shot per mount). useLayoutEffect avoids a top-then-jump flash.
  useLayoutEffect(() => {
    if (scrollRestoredRef.current) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    if (sessionScrollTop > 0 && el.scrollHeight > el.clientHeight) {
      el.scrollTop = sessionScrollTop;
      scrollRestoredRef.current = true;
    }
  }, [sorted.length]);

  const colHeaderClass = "flex items-center gap-1 cursor-pointer select-none text-xs font-medium uppercase tracking-wide hover:text-[var(--text-primary)] transition-colors";

  return (
    <div className="flex flex-col h-full" style={{ color: "var(--text-primary)" }}>
      {/* Library selector + view toggle + actions */}
      <div className="flex items-center gap-3 px-4 py-2 border-b shrink-0" style={{ borderColor: "var(--border-nav)" }}>
        {libraries.length > 1 && (
          <select
            value={activeLibId ?? ""}
            onChange={(e) => { setActiveLibId(e.target.value); setEntries([]); setBgScanQueue([]); handleSearchChange(""); }}
            className="text-sm rounded px-2 py-1"
            style={{ background: "var(--bg-tab-active)", color: "var(--text-primary)", border: "1px solid var(--border-nav)" }}
          >
            {libraries.map((lib) => (
              <option key={lib.id} value={lib.id}>{lib.name}</option>
            ))}
          </select>
        )}
        {activeLib && libraries.length <= 1 && (
          <span className="text-sm font-medium truncate" style={{ color: "var(--text-secondary)" }}>
            {activeLib.name}
          </span>
        )}

        <div className="ml-auto flex items-center gap-2 min-w-0">
          {entries.length > 0 && !isUntrackedStart && (
            <ContinueButton
              target={continueTarget}
              currentPage={continueTarget ? pageMap.get(continueTarget.entry.id) : undefined}
              onOpen={handleOpen}
              shortcut="Enter"
              className="max-w-[320px]"
            />
          )}

          {entries.length > 0 && (
            <button
              onClick={handleToolbarAniList}
              disabled={toolbarAniListFolder === null}
              aria-pressed={aniListPanelFolder !== null && aniListPanelFolder === toolbarAniListFolder}
              title={toolbarAniListFolder === null
                ? t(selectedIds.size > 0 ? "anilist.toolbarMixedSelection" : "anilist.toolbarNoSeries")
                : t(seriesLinks[toolbarAniListFolder] ? "anilist.toolbarView" : "anilist.toolbarLink", { folder: toolbarAniListFolder })}
              className="shrink-0 text-xs px-2.5 py-1 rounded-lg font-medium transition-colors enabled:hover:border-[var(--accent)] disabled:opacity-60"
              style={{
                background: "var(--bg-tab-active)",
                color: aniListPanelFolder !== null && aniListPanelFolder === toolbarAniListFolder ? "var(--accent)" : "var(--text-primary)",
                border: `1px solid ${aniListPanelFolder !== null && aniListPanelFolder === toolbarAniListFolder ? "var(--accent)" : "var(--border-nav)"}`,
              }}
            >
              {t("anilist.title")}
            </button>
          )}

          {/* Folders filter dropdown */}
          <FilterDropdown
            label={t("library.folders")}
            selectedCount={selectedFolders.size}
            searchPlaceholder={t("library.searchFolders")}
            width={240}
            onClear={() => setSelectedFolders(new Map())}
            renderItems={(folderSearch) =>
              (folderSearch.trim()
                ? allFolders.filter((f) => f.toLowerCase().includes(folderSearch.trim().toLowerCase()))
                : allFolders
              ).map((folder) => {
                const state = selectedFolders.get(folder);
                return (
                  <button
                    key={folder}
                    onClick={() => {
                      setSelectedFolders((prev) => {
                        const next = new Map(prev);
                        const cur = next.get(folder);
                        if (!cur) next.set(folder, "full");
                        else if (cur === "full") next.set(folder, "partial");
                        else next.delete(folder);
                        return next;
                      });
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left transition-colors hover:bg-[var(--bg-tab-active)]"
                    style={{ color: state ? "var(--text-primary)" : "var(--text-secondary)" }}
                  >
                    <span
                      className="shrink-0 w-4 h-4 rounded flex items-center justify-center text-[10px] font-bold"
                      style={{
                        border: state ? "none" : "1px solid var(--text-muted)",
                        background: state === "full"
                          ? "var(--color-selection)"
                          : state === "partial"
                            ? "transparent"
                            : "transparent",
                        color: state === "full"
                          ? "#fff"
                          : state === "partial"
                            ? "var(--text-primary)"
                            : "transparent",
                        ...(state === "partial" ? { border: "1px solid var(--text-primary)" } : {}),
                      }}
                    >
                      {state === "full" ? "✓" : state === "partial" ? "—" : ""}
                    </span>
                    <span className="flex-1 truncate font-mono">{folder}</span>
                  </button>
                );
              })
            }
          />

          {/* Tags filter dropdown */}
          <FilterDropdown
            label={t("library.tags")}
            selectedCount={selectedTags.size}
            searchPlaceholder={t("library.searchTags")}
            width={220}
            onClear={() => setSelectedTags(new Set())}
            renderItems={(tagSearch) => {
              const visibleTags = tagSearch.trim()
                ? allTags.filter((tg) => tg.tag.value.toLowerCase().includes(tagSearch.trim().toLowerCase()))
                : allTags;
              return (
                <>
                  {visibleTags.length === 0 && (
                    <p className="px-3 py-2 text-xs" style={{ color: "var(--text-muted)" }}>
                      {t("library.noTags")}
                    </p>
                  )}
                  {visibleTags.map(({ tag, count }) => {
                    const active = selectedTags.has(tag.value);
                    return (
                      <button
                        key={tag.value}
                        onClick={() => {
                          setSelectedTags((prev) => {
                            const next = new Set(prev);
                            if (next.has(tag.value)) next.delete(tag.value);
                            else next.add(tag.value);
                            return next;
                          });
                        }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left transition-colors hover:bg-[var(--bg-tab-active)]"
                        style={{
                          color: active ? "var(--text-primary)" : "var(--text-secondary)",
                          fontWeight: active ? 600 : undefined,
                        }}
                      >
                        <span
                          className="shrink-0 w-2 h-2 rounded-full"
                          style={{ background: tag.color ?? "var(--text-muted)" }}
                        />
                        <span className="flex-1 truncate">{tag.value}</span>
                        <span style={{ color: "var(--text-muted)" }}>{count}</span>
                      </button>
                    );
                  })}
                </>
              );
            }}
            footer={
              <button
                onClick={() => setTagManagerOpen(true)}
                className="w-full px-3 py-1.5 text-xs text-left transition-colors hover:bg-[var(--bg-tab-active)]"
                style={{ color: "var(--text-secondary)" }}
              >
                {t("library.manageTags")}
              </button>
            }
          />

          {/* Purge ghosts button — visible only when filtered view contains ghost entries */}
          {filteredGhosts.length > 0 && (
            <button
              onClick={() => setPurgeGhostsConfirm(true)}
              title={t("library.purgeGhosts")}
              className="flex items-center gap-1 text-xs px-2 py-1 rounded transition-colors"
              style={{
                background: "var(--bg-tab-active)",
                color: "var(--color-danger)",
                border: "1px solid var(--border-nav)",
              }}
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24"
                fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                aria-hidden="true">
                <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              {filteredGhosts.length}
            </button>
          )}

          {/* Favorites filter */}
          <button
            onClick={() => setShowFavoritesOnly((v) => !v)}
            title={t("library.favoritesOnly")}
            className="p-1.5 rounded transition-colors"
            style={{
              background: showFavoritesOnly ? "var(--color-favorite)" : "var(--bg-tab-active)",
              color: showFavoritesOnly ? "#fff" : "var(--text-secondary)",
              border: "1px solid var(--border-nav)",
            }}
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
              fill={showFavoritesOnly ? "currentColor" : "none"}
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
            </svg>
          </button>

          {/* View mode toggle */}
          <button
            onClick={handleViewModeToggle}
            title={viewMode === "details" ? t("library.viewGrid") : t("library.viewDetails")}
            className="p-1.5 rounded transition-colors"
            style={{
              background: "var(--bg-tab-active)",
              color: "var(--text-secondary)",
              border: "1px solid var(--border-nav)",
            }}
          >
            {viewMode === "details" ? <GridIcon /> : <DetailsIcon />}
          </button>

          {scanning && entries.length > 0 && (
            <div
              className="w-3.5 h-3.5 border-2 border-t-transparent rounded-full animate-spin shrink-0"
              style={{ borderColor: "var(--text-muted)", borderTopColor: "transparent" }}
              title={t("library.scanning")}
            />
          )}

          {activeLib && (
            <button
              onClick={openRemoveLibraryConfirm}
              className="text-xs px-2 py-1 rounded transition-colors"
              style={{ color: "var(--text-muted)" }}
              title={t("library.removeLibrary")}
            >
              ✕
            </button>
          )}
          <button
            onClick={handleAddLibrary}
            className="text-xs px-3 py-1 rounded-lg font-medium transition-all duration-200 hover:shadow-[0_0_20px_var(--glow)] hover:-translate-y-px"
            style={{ background: "var(--accent)", color: "var(--accent-ink)" }}
          >
            + {t("library.addLibrary")}
          </button>
        </div>
      </div>

      {!librariesLoaded ? (
        <div className="flex-1 flex items-center justify-center py-8" style={{ color: "var(--text-muted)" }}>
          <div className="w-5 h-5 border-2 border-t-transparent rounded-full animate-spin mr-2"
            style={{ borderColor: "var(--text-muted)", borderTopColor: "transparent" }} />
          {t("library.scanning")}
        </div>
      ) : libraries.length === 0 ? (
        <div className="flex-1 flex items-center justify-center px-8 text-center" style={{ color: "var(--text-muted)" }}>
          <p className="max-w-sm">{t("library.noLibraries")}</p>
        </div>
      ) : (
        // Row: the list column and, when open, the AniList series sidebar, which
        // takes width from the list (the cover grid reflows) instead of covering it.
        <div className="flex-1 flex min-h-0">
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          {/* Search */}
          <div className="flex items-center gap-2 px-4 py-2 shrink-0 border-b" style={{ borderColor: "var(--border-nav)" }}>
            <input
              type="text"
              value={search}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder={t("library.search")}
              className="flex-1 text-sm rounded-lg px-3 py-1.5 outline-none transition-colors bg-[var(--bg-tab-active)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] border border-[var(--border-nav)] focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--glow-soft)]"
            />
            {searchQuery !== "" && hasActiveFilters && (
              <button
                onClick={() => setSearchAllLibrary((v) => !v)}
                title={t("library.searchAllLibraryHint")}
                aria-pressed={searchAllLibrary}
                className="shrink-0 flex items-center gap-1.5 text-xs px-2 py-1 rounded transition-colors"
                style={{
                  background: searchAllLibrary ? "var(--accent)" : "var(--bg-tab-active)",
                  color: searchAllLibrary ? "var(--accent-ink)" : "var(--text-secondary)",
                  border: "1px solid var(--border-nav)",
                }}
              >
                {t("library.searchAllLibrary")}
                {!searchAllLibrary && hiddenMatchCount > 0 && (
                  <span className="tabular-nums" style={{ color: "var(--accent)" }}>+{hiddenMatchCount}</span>
                )}
              </button>
            )}
            <button
              onClick={handleItemCountToggle}
              title={showItemCount ? t("library.hideItemCount") : t("library.showItemCount")}
              className="text-sm shrink-0 tabular-nums px-1 py-1 rounded transition-colors hover:bg-[var(--bg-tab-active)]"
              style={{ color: showItemCount ? "var(--text-secondary)" : "var(--text-muted)" }}
            >
              {showItemCount ? t("library.resultCount", { count: filtered.length }) : "•••"}
            </button>
          </div>

          {/* Column headers — details mode only */}
          {viewMode === "details" && (
            <div
              className="flex items-center gap-4 px-4 py-2 border-b shrink-0"
              style={{ borderColor: "var(--border-nav)", color: "var(--text-muted)" }}
            >
              <div className={COL_STAR} />
              <div className={COL_RATING} />
              <button className={`${colHeaderClass} ${COL_WIDTHS.name}`} onClick={() => handleSortClick("name")}>
                {t("library.colName")}{sortIndicator("name")}
              </button>
              <button className={`${colHeaderClass} ${COL_WIDTHS.size} justify-end`} onClick={() => handleSortClick("size")}>
                {t("library.colSize")}{sortIndicator("size")}
              </button>
              <button className={`${colHeaderClass} ${COL_WIDTHS.date}`} onClick={() => handleSortClick("date")}>
                {t("library.colDate")}{sortIndicator("date")}
              </button>
              <button className={`${colHeaderClass} ${COL_WIDTHS.folder}`} onClick={() => handleSortClick("folder")}>
                {t("library.colFolder")}{sortIndicator("folder")}
              </button>
              <button className={`${colHeaderClass} ${COL_WIDTHS.lastOpened}`} onClick={() => handleSortClick("lastOpened")}>
                {t("library.colLastOpened")}{sortIndicator("lastOpened")}
              </button>
              <button className={`${colHeaderClass} ${COL_WIDTHS.pages} justify-end`} onClick={() => handleSortClick("pages")}>
                {t("library.colPages")}{sortIndicator("pages")}
              </button>
            </div>
          )}

          {/* Content */}
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-y-auto"
            onScroll={(e) => { sessionScrollTop = e.currentTarget.scrollTop; }}
            onClick={(e) => { if (e.target === e.currentTarget) setSelectedIds(new Set()); }}
          >
            {scanning && entries.length === 0 && (
              <div className="flex items-center justify-center py-8" style={{ color: "var(--text-muted)" }}>
                <div className="w-5 h-5 border-2 border-t-transparent rounded-full animate-spin mr-2"
                  style={{ borderColor: "var(--text-muted)", borderTopColor: "transparent" }} />
                {t("library.scanning")}
              </div>
            )}
            {!scanning && sorted.length === 0 && (
              <div className="flex items-center justify-center py-8 px-8 text-center" style={{ color: "var(--text-muted)" }}>
                {t("library.empty")}
              </div>
            )}

            {viewMode === "details"
              ? sorted.map((entry) => (
                  <LibraryDetailsRow
                    key={entry.id}
                    entry={entry}
                    rootPath={activeLib?.rootPath ?? ""}
                    notFound={notFoundIds.has(entry.id)}
                    ambiguous={ambiguousCandidates.has(entry.id)}
                    selected={selectedIds.has(entry.id)}
                    onOpen={handleOpen}
                    onSelect={handleItemClick}
                    onToggleFavorite={handleToggleFavorite}
                    onRate={handleRate}
                    onContextMenu={handleContextMenu}
                    showProgressBar={showProgressBar}
                    currentPage={pageMap.get(entry.id) ?? 0}
                    aniListTitle={seriesLinks[seriesFolderName(entry.currentPath)]?.title}
                    onOpenAniList={handleOpenAniList}
                  />
                ))
              : (
                <div
                  className="p-4"
                  style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: "1.25rem" }}
                  onClick={(e) => { if (e.target === e.currentTarget) setSelectedIds(new Set()); }}
                >
                  {sorted.map((entry) => (
                    <LibraryCard
                      key={entry.id}
                      entry={entry}
                      notFound={notFoundIds.has(entry.id)}
                      ambiguous={ambiguousCandidates.has(entry.id)}
                      selected={selectedIds.has(entry.id)}
                      onOpen={handleOpen}
                      onSelect={handleItemClick}
                      onToggleFavorite={handleToggleFavorite}
                      onRate={handleRate}
                      onContextMenu={handleContextMenu}
                      showProgressBar={showProgressBar}
                      currentPage={pageMap.get(entry.id) ?? 0}
                      showPageCount={showPageCount}
                      aniListTitle={seriesLinks[seriesFolderName(entry.currentPath)]?.title}
                      onOpenAniList={handleOpenAniList}
                    />
                  ))}
                </div>
              )
            }

            {contextMenu && (
              <ContextMenu
                x={contextMenu.x}
                y={contextMenu.y}
                entries={contextMenu.entries}
                ambiguousCandidates={ambiguousCandidates}
                onOpenInNewWindow={(entry) => { invoke("open_new_window", { path: entry.currentPath, libraryId: entry.libraryId }).catch(console.error); setContextMenu(null); }}
                onRevealInFolder={(entry) => { revealItemInDir(entry.currentPath).catch(console.error); setContextMenu(null); }}
                onEditTags={(entries) => { setTagEditorEntries(entries); setContextMenu(null); }}
                onResolveLocation={(entry, candidates) => { setResolveTarget({ entry, candidates }); setContextMenu(null); }}
                onResetProgress={handleResetProgress}
                onMarkAsRead={handleMarkAsRead}
                onMoveToFolder={async (entries) => {
                  const folders = await invoke<string[]>("list_subdirs", { root: activeLib!.rootPath });
                  // Menu dismissed meanwhile, maybe to switch libraries: these folders may not be the active one's.
                  if (contextMenuRef.current !== contextMenu) return;
                  setAvailableFolders(folders);
                  setMoveFolderTarget(entries);
                  setContextMenu(null);
                }}
                onRename={(entry) => { setRenameTarget(entry); setContextMenu(null); }}
                onLinkAniList={handleOpenAniList}
                aniListLinked={
                  contextMenu.entries.length === 1 &&
                  seriesLinks[seriesFolderName(contextMenu.entries[0].currentPath)] !== undefined
                }
                onCopyFilename={handleCopyFilename}
                onDelete={(entries) => {
                  const allGhost = entries.every((e) => notFoundIds.has(e.id));
                  if (allGhost) handleDeleteEntries(entries);
                  else setDeleteConfirmEntries(entries);
                  setContextMenu(null);
                }}
                onClose={() => setContextMenu(null)}
              />
            )}
          </div>
        </div>

        {/* A restored folder that has since been unlinked stays hidden instead of erroring. */}
        {aniListPanelFolder !== null && seriesLinks[aniListPanelFolder] && (
          <AniListSeriesPanel
            key={aniListPanelFolder}
            folderName={aniListPanelFolder}
            cachedLink={seriesLinks[aniListPanelFolder]}
            onRelink={() => { setAniListLinkFolder(aniListPanelFolder); setAniListPanelFolder(null); }}
            onUnlink={() => {
              handleSaveSeriesLink(aniListPanelFolder, undefined).catch(console.error);
              setAniListPanelFolder(null);
            }}
            onLinkChanged={(link) => handleSeriesLinkRefreshed(aniListPanelFolder, link)}
            onClose={() => setAniListPanelFolder(null)}
            continueAction={panelSeriesEntries.length > 0 && (
              <ContinueButton
                target={panelContinueTarget}
                currentPage={panelContinueTarget ? pageMap.get(panelContinueTarget.entry.id) : undefined}
                onOpen={handleOpen}
                className="self-start max-w-full"
              />
            )}
          />
        )}
        </div>
      )}

      {tagEditorEntries && (
        <TagEditor
          entries={tagEditorEntries}
          onSave={handleTagSave}
          onClose={() => setTagEditorEntries(null)}
          allTagValues={allTagValues}
          recentTags={recentTags}
          onRecordRecent={handleRecordRecentTags}
        />
      )}

      {tagManagerOpen && (
        <TagManager
          entries={entries}
          onRename={handleRenameTag}
          onRecolor={handleRecolorTag}
          onDelete={handleDeleteTag}
          onClose={() => setTagManagerOpen(false)}
        />
      )}

      {moveFolderTarget && (
        <MoveFolderModal
          entries={moveFolderTarget}
          folders={availableFolders}
          rootPath={activeLib?.rootPath ?? ""}
          onMove={handleMoveToFolder}
          onClose={() => setMoveFolderTarget(null)}
        />
      )}

      {aniListLinkFolder !== null && (
        <AniListLinkModal
          folderName={aniListLinkFolder}
          currentLink={seriesLinks[aniListLinkFolder]}
          onSave={(link) => { handleSaveSeriesLink(aniListLinkFolder, link).catch(console.error); }}
          onClose={() => setAniListLinkFolder(null)}
        />
      )}

      {renameTarget && (
        <RenameModal
          entry={renameTarget}
          onRename={handleRename}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {deleteConfirmEntries && (
        <DeleteConfirmModal
          entries={deleteConfirmEntries}
          onConfirm={() => handleDeleteEntries(deleteConfirmEntries)}
          onClose={() => setDeleteConfirmEntries(null)}
        />
      )}

      {removeLibraryConfirm && activeLib && (
        <RemoveLibraryConfirmModal
          libraryName={activeLib.name}
          keepData={keepDataOnRemove}
          onConfirm={() => { handleRemoveLibrary(); setRemoveLibraryConfirm(false); }}
          onClose={() => setRemoveLibraryConfirm(false)}
        />
      )}

      {resolveTarget && (
        <ResolveLocationModal
          entry={resolveTarget.entry}
          candidates={resolveTarget.candidates}
          rootPath={activeLib?.rootPath ?? ""}
          onResolve={handleResolveLocation}
          onClose={() => setResolveTarget(null)}
        />
      )}

      {purgeGhostsConfirm && (
        <PurgeGhostsModal
          ghosts={filteredGhosts}
          onConfirm={() => handlePurgeGhosts(filteredGhosts)}
          onClose={() => setPurgeGhostsConfirm(false)}
        />
      )}
    </div>
  );
}

export default LibraryView;
