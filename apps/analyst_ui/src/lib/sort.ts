/** Client-side column sorting for the listing tables. Pure helpers so pages
 *  keep a single `SortState` and pass row accessors per column key. */

export type SortDir = "asc" | "desc";

export interface SortState<K extends string = string> {
  key: K;
  dir: SortDir;
}

/** Click behaviour: a new column starts at its default direction; clicking
 *  the active column flips it. There is no "off" third state — the unsorted
 *  server order is only the initial state. */
export function nextSort<K extends string>(
  prev: SortState<K> | null,
  key: K,
  defaultDir: SortDir = "asc",
): SortState<K> {
  if (!prev || prev.key !== key) return { key, dir: defaultDir };
  return { key, dir: prev.dir === "asc" ? "desc" : "asc" };
}

export type SortValue = string | number | null | undefined;

/** Stable sort by the active column. Numbers compare numerically, strings
 *  case-insensitively (numeric-aware); empty values always sink to the end
 *  regardless of direction so "—" cells never crowd the top of a queue. */
export function sortRows<T, K extends string>(
  rows: T[],
  sort: SortState<K> | null,
  accessors: Record<K, (row: T) => SortValue>,
): T[] {
  if (!sort) return rows;
  const acc = accessors[sort.key];
  if (!acc) return rows;
  const mul = sort.dir === "asc" ? 1 : -1;
  return rows
    .map((row, i) => [row, i] as const)
    .sort(([ra, ia], [rb, ib]) => {
      const va = acc(ra);
      const vb = acc(rb);
      const aEmpty = va == null || va === "";
      const bEmpty = vb == null || vb === "";
      if (aEmpty || bEmpty) return aEmpty && bEmpty ? ia - ib : aEmpty ? 1 : -1;
      const c =
        typeof va === "number" && typeof vb === "number"
          ? va - vb
          : String(va).localeCompare(String(vb), undefined, {
              sensitivity: "base",
              numeric: true,
            });
      return c !== 0 ? c * mul : ia - ib;
    })
    .map(([row]) => row);
}
