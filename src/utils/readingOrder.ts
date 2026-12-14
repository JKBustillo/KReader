import { parseReadingUnit } from "./anilistParse";
import { basename, normalizePath } from "./folderUtils";

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

const folderOf = (path: string) => {
  const normalized = normalizePath(path);
  return normalized.substring(0, normalized.lastIndexOf("/"));
};

type Keyed<T> = { item: T; path: string; group: string | null; season: number; order: number };

/**
 * Orders files by name, except that the chapters (or volumes) of one series in one folder are kept
 * together, sorted by their parsed number, where the first of them falls in name order. That puts
 * "Episode 1".."Episode 16" before "Chapter 17" although "C" sorts before "E". The series is the text
 * before the number, so "Season 2 Chapter 1" or "Beta 1" never mix with "Season 1 Chapter 2" or "Alpha 2".
 * Extras and unparseable names keep their name position, so an extra between two chapters ends up
 * after the whole run.
 */
export function sortByReadingOrder<T>(items: T[], pathOf: (item: T) => string): T[] {
  const keyed: Keyed<T>[] = items
    .map((item) => {
      const path = pathOf(item);
      const unit = parseReadingUnit(basename(path));
      if (unit.kind === "extra") return { item, path, group: null, season: 0, order: 0 };
      const season = unit.kind === "chapter" ? (unit.season ?? 1) : 0;
      return { item, path, group: `${folderOf(path)}\0${unit.kind}\0${unit.series}`, season, order: unit.order };
    })
    .sort((a, b) => byName(a.path, b.path));

  const groups = new Map<string, Keyed<T>[]>();
  for (const k of keyed) {
    if (k.group === null) continue;
    const members = groups.get(k.group);
    if (members) members.push(k);
    else groups.set(k.group, [k]);
  }

  const result: T[] = [];
  for (const k of keyed) {
    if (k.group === null) { result.push(k.item); continue; }
    const members = groups.get(k.group);
    if (!members) continue;
    members.sort((a, b) => a.season - b.season || a.order - b.order || byName(a.path, b.path));
    for (const m of members) result.push(m.item);
    groups.delete(k.group);
  }
  return result;
}
