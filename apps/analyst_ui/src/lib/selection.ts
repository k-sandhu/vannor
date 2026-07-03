/** Row-selection model for the queue tables (issue #102). Pure helpers + a
 *  small React hook so each listing page adopts multi-select with a minimal
 *  per-row diff: a checkbox cell, a tri-state header, and a contextual
 *  SelectionBar. Selection is keyed by stable row id (never index), so it
 *  survives client-side sorting/filtering and the caller decides when to clear
 *  (e.g. on a filter change). */

import { useCallback, useMemo, useState } from "react";

/** Tri-state for the header checkbox over the currently-visible rows. */
export type HeaderState = "none" | "some" | "all";

/** Header state for `ids` (the visible rows) given the selected set. "some"
 *  drives the indeterminate header checkbox. Empty visible rows read "none". */
export function headerState(ids: string[], selected: ReadonlySet<string>): HeaderState {
  if (ids.length === 0) return "none";
  let hits = 0;
  for (const id of ids) if (selected.has(id)) hits++;
  if (hits === 0) return "none";
  return hits === ids.length ? "all" : "some";
}

/** Toggle one id in/out of the set (returns a NEW set — never mutates). */
export function toggleOne(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Header toggle: when every visible row is already selected, clear them all;
 *  otherwise add all visible rows (preserving any selection off-screen). */
export function toggleAll(selected: ReadonlySet<string>, ids: string[]): Set<string> {
  const next = new Set(selected);
  const allOn = ids.length > 0 && ids.every((id) => next.has(id));
  if (allOn) for (const id of ids) next.delete(id);
  else for (const id of ids) next.add(id);
  return next;
}

/** Shift-click range select: select the inclusive slice of `ordered` between
 *  the anchor and target (in either visual direction), added to the current
 *  set. Missing anchor/target degrades to a single toggle of the target. */
export function selectRange(
  selected: ReadonlySet<string>,
  ordered: string[],
  anchorId: string | null,
  targetId: string,
): Set<string> {
  const ti = ordered.indexOf(targetId);
  const ai = anchorId == null ? -1 : ordered.indexOf(anchorId);
  if (ti < 0 || ai < 0) return toggleOne(selected, targetId);
  const [lo, hi] = ai <= ti ? [ai, ti] : [ti, ai];
  const next = new Set(selected);
  for (let i = lo; i <= hi; i++) next.add(ordered[i]);
  return next;
}

/** Drop any selected ids that are no longer present in `ids` (e.g. after a
 *  server refetch removed rows). Returns the same set reference when unchanged
 *  so callers can skip a state update. */
export function pruneSelection(selected: ReadonlySet<string>, ids: string[]): Set<string> {
  const present = new Set(ids);
  let changed = false;
  const next = new Set<string>();
  for (const id of selected) {
    if (present.has(id)) next.add(id);
    else changed = true;
  }
  return changed ? next : (selected as Set<string>);
}

export interface SelectionApi {
  /** The selected ids in insertion order. */
  selectedIds: string[];
  /** Set form for O(1) membership tests in row renderers. */
  selectedSet: ReadonlySet<string>;
  count: number;
  isSelected: (id: string) => boolean;
  /** Header tri-state over the given visible rows. */
  headerStateFor: (ids: string[]) => HeaderState;
  /** Toggle one row. `ordered`+`shiftKey` enable range select from the last
   *  anchor; without them it's a plain single toggle. */
  toggle: (id: string, opts?: { ordered?: string[]; shiftKey?: boolean }) => void;
  /** Header checkbox: select/clear all visible rows. */
  toggleVisible: (ids: string[]) => void;
  /** Drop ids no longer in `ids` (call after a refetch). */
  prune: (ids: string[]) => void;
  /** Clear the whole selection (the SelectionBar's ✕ and filter changes). */
  clear: () => void;
}

/** Selection state hook. Keeps the set + a shift-click anchor; everything else
 *  is the pure helpers above. */
export function useSelection(): SelectionApi {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);

  const toggle = useCallback(
    (id: string, opts?: { ordered?: string[]; shiftKey?: boolean }) => {
      if (opts?.shiftKey && opts.ordered && anchor) {
        setSelected((s) => selectRange(s, opts.ordered!, anchor, id));
      } else {
        setSelected((s) => toggleOne(s, id));
        setAnchor(id);
      }
    },
    [anchor],
  );

  const toggleVisible = useCallback((ids: string[]) => {
    setSelected((s) => toggleAll(s, ids));
  }, []);

  const prune = useCallback((ids: string[]) => {
    setSelected((s) => pruneSelection(s, ids));
  }, []);

  const clear = useCallback(() => {
    setSelected(new Set());
    setAnchor(null);
  }, []);

  const selectedIds = useMemo(() => [...selected], [selected]);

  return {
    selectedIds,
    selectedSet: selected,
    count: selected.size,
    isSelected: (id: string) => selected.has(id),
    headerStateFor: (ids: string[]) => headerState(ids, selected),
    toggle,
    toggleVisible,
    prune,
    clear,
  };
}

// --- client-side bulk runner -------------------------------------------------

/** One row's outcome in a bulk run. */
export interface BulkOutcome {
  id: string;
  /** Human label for the report row (ref/name), falls back to id. */
  label: string;
  ok: boolean;
  error?: string;
}

export interface BulkProgress {
  done: number;
  total: number;
  outcomes: BulkOutcome[];
  running: boolean;
}

/** Run an async per-id action over a selection sequentially (the gateway has
 *  no bulk endpoint yet — v1 loops client-side), reporting progress after each
 *  row and collecting a per-row success/failure outcome. Never throws: a failed
 *  row is captured as `ok:false` so the batch always completes and the report
 *  shows partial failures. `onProgress` lets the page render a live indicator. */
export async function runBulk(
  items: { id: string; label: string }[],
  action: (id: string) => Promise<unknown>,
  onProgress?: (p: BulkProgress) => void,
): Promise<BulkOutcome[]> {
  const outcomes: BulkOutcome[] = [];
  const total = items.length;
  onProgress?.({ done: 0, total, outcomes: [], running: total > 0 });
  for (const item of items) {
    try {
      await action(item.id);
      outcomes.push({ id: item.id, label: item.label, ok: true });
    } catch (e) {
      outcomes.push({
        id: item.id,
        label: item.label,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    onProgress?.({ done: outcomes.length, total, outcomes: [...outcomes], running: outcomes.length < total });
  }
  return outcomes;
}

/** Tally a finished outcome list for the toast / report header. */
export function summarizeOutcomes(outcomes: BulkOutcome[]): { ok: number; failed: number; total: number } {
  const ok = outcomes.filter((o) => o.ok).length;
  return { ok, failed: outcomes.length - ok, total: outcomes.length };
}
