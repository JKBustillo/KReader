# KReader

A lightweight desktop reader for comics and documents, built with Tauri + React + TypeScript.

It reads comic archives, PDFs, EPUB e-books, and standalone images, and includes a built-in library system for organizing and browsing your collection.

## Supported formats

| Format | Description |
|--------|-------------|
| `.cbz` / `.zip` | Comic Book ZIP — a ZIP of images (most common comic format) |
| `.cbr` / `.rar` | Comic Book RAR — a RAR of images |
| `.pdf` | PDF documents |
| `.epub` | EPUB e-books — reflowable text with chapters, table of contents and adjustable font size |
| Images | `.jpg` `.jpeg` `.png` `.gif` `.webp` `.bmp` `.avif` — opening one loads the whole folder as pages |

## Features

### Reader

- **Multiple view modes** — single page, double page, cascade (all pages scrollable vertically, height-capped), and webtoon (continuous vertical scroll, no gaps).
- **Page bar** — a thin line on the left edge of the comic reader with one segment per page (read, current, pending, and bookmarks). Hover it to widen it and see the page number; click to jump there. It can be turned off in settings.
- **Large files** — comics and PDFs are streamed page by page instead of being loaded whole, so multi-gigabyte files open (and stay open) without running the app out of memory.
- **PDF cascade** — PDFs also support cascade mode (`C`): continuous vertical scroll that renders pages on demand to keep memory bounded, with selectable text on each page.
- **EPUB reading** — reflowable e-books with a chapter table of contents (`T`), adjustable font size (`+` / `−`, remembered between books), an optional double-page spread on wide windows (`D`, also remembered), and the book styled to match the app's light/dark theme. Your reading position is remembered and the book-wide progress is cached so reopening is instant; pin the progress indicator with `P`, and click it to cycle between overall percent, pages within the current chapter (which grow/shrink with the font size), and a stable book-wide page count.
- **Bookmarks** — toggle bookmarks per page and jump between them; persisted per file.
- **Reading progress** — remembers the last page for each file. Files opened from a library also reopen with the view style you last used in that library (single/double page, cascade or webtoon, zoom, reading direction and page gap; PDFs keep their own cascade and zoom), so a manga library can stay paged while a webtoon library always opens in webtoon mode. Files opened from elsewhere remember their cascade mode per file.
- **Sibling navigation** — jump to the previous/next comic in the same folder without leaving the reader. Every file you open shows its name briefly at the top, so you always know which one just loaded.
- **Zoom** — scale content between 20% and 300% in 10% steps. In the comic reader, a step that would pass the size where the page exactly fills the window's height or width stops there first.
- **RTL support** — right-to-left reading direction for manga.
- **Fullscreen** — toggle with a key or by double-clicking anywhere.
- **Recent files** — keeps a list of the last 10 opened files for quick access.

### Library

A built-in collection manager for browsing large libraries:

- **Folder scanning** — point KReader at a folder and it indexes all supported files recursively. With several libraries, the last one you had open is selected again on the next launch.
- **Two view modes** — grid (cover thumbnails) and details (sortable table).
- **Sorting** — by name, size, date, last opened, or page count.
- **Filtering** — by tags and by folders (recursive or direct-children-only), with union semantics.
- **Search** — by file name. When filters are active, a **Whole library** button next to the search box (showing how many matches the filters are hiding) temporarily ignores the folder, tag and favorites filters; clearing the search text restores them as they were.
- **Item count** — the number of listed files is shown next to the search box; click it to hide it, and click the `•••` left in its place to bring it back. The choice is remembered.
- **Tags** — auto-parsed from filename brackets (e.g. `[Circle (Author)]`) plus your own custom tags, editable individually or in bulk. The tag input suggests your recently-assigned tags the moment you focus it, so common tags are one click away. From the tags filter you can also **manage tags library-wide**: rename, recolor or delete a custom tag across every comic at once (renaming into an existing tag merges them).
- **Ratings** — 1–5 stars per entry.
- **Favorites & reading state** — mark entries as favorite and as read / in-progress; filter to favorites only. The favorites filter is remembered per library between sessions, and a setting controls whether it respects the active folder filter (off by default, so favorites from every folder are shown).
- **Continue reading** — a button at the top of the library (or **Enter** with nothing selected) resumes the file you last opened, at its page; once that file is finished it starts the next unread one in the same folder, in chapter order (so "Episode 1" comes before "Chapter 17" even when the naming changes mid-series). A file not started yet is only offered if its folder is linked to AniList. The AniList series panel has the same button for its series.
- **Reading progress bar** — optional per-card/row progress indicator.
- **Metadata that sticks to the file** — your custom tags, favorites, ratings and reading state are saved per file, so they're restored if you remove and re-add the same folder (toggleable in settings).
- **Missing files are hidden** — when a file disappears from disk it drops out of the library view, but its data is kept: if it comes back it reappears with its reading state, tags and rating, and at the same page. A setting shows them again, marked as not found, with a button to purge them.
- **Cover thumbnails** — extracted and cached on disk.
- **File management** — open an entry in a new window, show it in its containing folder, rename a file, move entries to subfolders, send them to the OS trash, or copy file names to the clipboard (right-click; multi-selection copies one name per line; open-in-new-window, open containing folder and rename are single-selection). Renaming or moving keeps your tags, favorites, ratings, reading state and reading position, also when you move a file within the library folder from outside KReader. Moving never overwrites a file with the same name: it stays where it was and is listed. Actions on several files only affect the ones on screen: anything a search or filter hides is deselected. Removing a library asks for confirmation first.
- **AniList sync** — connect your AniList account in settings, then right-click any file and pick *Link series to AniList…* to link its folder to an AniList entry (the link follows the folder name, so moving the folder keeps it). When you finish a file, KReader reads the number in its name and updates AniList: `Tomo 08` / `Vol. 8` / `v08` set volumes read (plus an estimated chapter count when AniList knows both totals), while `Episode 37`, `Capítulo 12`, chapter ranges like `85-91` and `Season 2 Ep. 3` (counted on from earlier seasons) set chapters read. Progress never goes down, the series moves to *Current* and then *Completed* when you reach the total, and extras (epilogues, specials) are ignored. A short notice confirms each update with an **Undo** button; after it fades, a small mark stays at the bottom center, and hovering it shows the last notice again until you open another file. While offline, updates are queued and sent later. Linked series show an `AL` badge: click it (or right-click → *View on AniList…*, or the *AniList* button at the top of the library, which opens the selected series, or else the last one you opened, or else the one *Continue* points to) to open the series panel, with the cover, genres and synopsis, your status, chapters and volumes read, and your score in your account's format (10, 10 with decimals, 100, 5 stars or 3 smileys), plus a *Private* switch that hides the series from your public AniList profile. Edit them and hit **Save**, or relink or unlink the folder. The panel works offline: it shows the last saved data, and your edits are sent when you reconnect.
- **Export / import** — back up or transfer your whole library, including your per-file metadata and AniList links (never your AniList login).
- **Automatic backups** — optional: KReader snapshots your library on startup (at most once a day) and keeps the most recent few.

### App

- **Multiple windows** — open several reader windows at once; they run in a single process and share state, so bookmarks and settings never clobber each other. Library changes made in one (favorites, ratings, tags, reading progress, files moved or deleted, libraries added or removed) show up in the others right away, while each keeps its own open library, search, filters and sorting.
- **Themes** — dark and light.
- **Languages** — English and Spanish.
- **File association** — `.cbz`, `.cbr`, `.epub`, `.pdf`, `.zip`, and `.rar` files can be opened directly with KReader from your OS.

## Keyboard shortcuts

### Global

| Key | Action |
|-----|--------|
| `F` / `F11` | Toggle fullscreen |
| `X` | Close window |
| Double-click | Toggle fullscreen |

### Library

| Key | Action |
|-----|--------|
| `Enter` | Continue reading (with nothing selected) |
| `Escape` | Clear the selection, then close the AniList panel |

### Reader

| Key | Action |
|-----|--------|
| `←` / `→` | Previous / next page (respects RTL) |
| `PageUp` / `PageDown` · `Shift + Space` / `Space` | Scroll, or turn page when at edge |
| `Home` / `End` | Jump to first / last page |
| `Ctrl + ←` / `Ctrl + →` | Previous / next comic in the same folder |
| `W` | Toggle webtoon mode |
| `C` | Toggle cascade mode |
| `B` | Toggle bookmark on current page |
| `[` / `]` | Jump to previous / next bookmark |
| `D` | Toggle double-page mode |
| `S` | Toggle RTL reading direction |
| `G` | Toggle gap between pages |
| `+` / `-` | Zoom in / out |
| `I` | Toggle info overlay |
| `P` | Pin / unpin page number permanently |
| `Escape` | Close reader, return to home screen |

### EPUB reader

| Key | Action |
|-----|--------|
| `←` / `→` · `PageUp` / `PageDown` · `Shift + Space` / `Space` | Previous / next page |
| `Home` / `End` | First / last chapter |
| `+` / `−` | Increase / decrease font size |
| `T` | Toggle table of contents |
| `D` | Toggle double page (two columns when the window is wide enough) |
| `P` | Pin the progress indicator so it stays visible |
| Click the progress | Cycle display: percent / chapter pages / total pages |
| `I` | Toggle info overlay (chapter + progress) |
| `F` / `F11` | Toggle fullscreen |
| `X` | Close window |
| `Escape` | Close the table of contents, or close the reader |

## Development

```bash
# Install dependencies
npm install

# Start in development mode (Vite + Tauri window)
npm run dev

# Build for production
npm run build

# Lint
npm run lint
```

> Requires [Rust](https://www.rust-lang.org/tools/install) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.
>
> Vite's dev server must run on port 1420 — Tauri hardcodes this in `tauri.conf.json`.

## Tech stack

- [Tauri v2](https://tauri.app/) — native desktop shell
- [React 19](https://react.dev/) + [TypeScript](https://www.typescriptlang.org/)
- [Vite](https://vitejs.dev/) — frontend tooling
- [Tailwind CSS v4](https://tailwindcss.com/)
- [react-i18next](https://react.i18next.com/) — internationalization (en/es)
- [pdfjs-dist](https://github.com/mozilla/pdf.js) — PDF rendering
- [epubjs](https://github.com/futurepress/epub.js/) — EPUB rendering
- Rust crates: [`unrar`](https://crates.io/crates/unrar) (CBR extraction & page counting), [`lopdf`](https://crates.io/crates/lopdf) (PDF page counting), [`zip`](https://crates.io/crates/zip) (CBZ pages & covers), [`trash`](https://crates.io/crates/trash) (send to OS trash)
- [`@tauri-apps/plugin-store`](https://github.com/tauri-apps/plugins-workspace/tree/v2/plugins/store) — key-value persistence
