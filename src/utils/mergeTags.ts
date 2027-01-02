import type { Tag } from "../types/library";

/** One edit of an entry's custom tags: the list the user started from and the one they left. */
export type TagUpdate = { id: string; before: Tag[]; after: Tag[] };

const findTag = (tags: Tag[], value: string) => tags.find((t) => t.value === value);

/**
 * Applies only what an edit changed (`before` -> `after`) to `current`, which another window may
 * have changed meanwhile, so neither edit undoes the other. A tag removed by either one stays removed.
 */
export function mergeTags({ before, after }: Omit<TagUpdate, "id">, current: Tag[]): Tag[] {
  const edited = after
    .filter((t) => !findTag(before, t.value) || findTag(current, t.value))
    .map((t) => {
      const isRecolored = findTag(before, t.value)?.color !== t.color;
      return isRecolored ? t : findTag(current, t.value) ?? t;
    });
  const addedElsewhere = current.filter((t) => !findTag(before, t.value) && !findTag(after, t.value));
  return [...edited, ...addedElsewhere];
}
