import type { LibraryEntry } from "../types/library";
import { markOpened, setReadingState, setTotalPages } from "./libraryStore";
import { syncCompletedEntries } from "./anilistSync";

const MILLIS_PER_SECOND = 1000;

/**
 * Begins library reading bookkeeping for an entry opened outside LibraryView
 * (e.g. a sibling reached via Ctrl+Arrow, while LibraryView is unmounted).
 *
 * Mirrors the persistence side of `LibraryView.handleOpen` but writes straight
 * to `.library.dat` via libraryStore — no React state, since the library UI is
 * not mounted during reading and rescans on return. Marks the entry opened
 * (lastOpenedAt + in_progress unless already completed) and returns the
 * completion / page-count callbacks the reader fires on its last page / load.
 */
export function startLibraryReadingSession(entry: LibraryEntry): {
  onComplete?: () => void;
  onPagesLoaded: (total: number) => void;
} {
  const now = Math.floor(Date.now() / MILLIS_PER_SECOND);
  markOpened(entry, now).catch(console.error);

  const onComplete = entry.readingState === "completed"
    ? undefined
    : () => {
        setReadingState(entry.id, entry.libraryId, "completed").catch(console.error);
        syncCompletedEntries([entry]).catch(console.error);
      };

  const onPagesLoaded = (total: number) => {
    setTotalPages(entry.id, entry.libraryId, total).catch(console.error);
  };

  return { onComplete, onPagesLoaded };
}
