// Shared "is this decision-ready, and what's missing?" vocabulary (issue #265,
// Track W — Evidence Workbench). Pure, backend-independent helpers that turn data
// the caller ALREADY has (documents present by type, screening recency) into a
// consistent readiness surface. No React, no fetch, no new API.
//
// The case panel (W1) and customer header (W3) both consume this, so readiness
// looks and computes the same everywhere. Labels are i18n keys here — the
// components resolve them — except the doc-type keys, which the caller passes in
// as `label` already-localised? No: callers pass i18n keys and the components
// translate (see components/Readiness.tsx). Keeping these helpers free of
// react-i18next keeps them trivially testable.

export type ReadinessState = "ok" | "missing" | "warn" | "na";

export interface ReadinessItem {
  /** Stable identity for the row (e.g. the doc type or "screening"). */
  key: string;
  /** i18n key OR plain text for the row label — the component resolves it. */
  label: string;
  state: ReadinessState;
  /** Optional secondary line (i18n key or plain text), e.g. "stale". */
  detail?: string;
}

export interface ReadinessSummary {
  /** ready = everything required is satisfied; review = a soft warning; blocked
   *  = at least one required item is outright missing. */
  state: "ready" | "review" | "blocked";
  items: ReadinessItem[];
  /** Labels of the items that are `missing` — what the caller must obtain. */
  blockers: string[];
}

/** i18n key for the label of a required document type. Falls back to the raw
 *  type so an unknown required key still renders something readable. */
export function docLabelKey(docType: string): string {
  switch (docType) {
    case "passport":
      return "readinessDocPassport";
    case "id":
      return "readinessDocId";
    case "proof_of_address":
      return "readinessDocAddress";
    default:
      return docType;
  }
}

/** One readiness item per required document type, in the order requested:
 *  `ok` if at least one document of that type is present, else `missing`.
 *  Extra document types beyond `required` are ignored. */
export function computeDocCompleteness(
  docs: { docType: string }[],
  required: string[],
): ReadinessItem[] {
  const present = new Set(docs.map((d) => d.docType));
  return required.map((docType) => ({
    key: docType,
    label: docLabelKey(docType),
    state: present.has(docType) ? "ok" : "missing",
  }));
}

/** Screening recency as a readiness item:
 *  - never screened (`screenedTs` undefined) → `missing`
 *  - screened within `maxAgeDays` (inclusive) → `ok`
 *  - older than the window → `warn` (a soft "re-screen", not a hard block).
 *  `now` is injectable for deterministic tests; defaults to wall-clock. */
export function screeningFreshness(
  screenedTs?: number,
  maxAgeDays = 365,
  now: number = Date.now(),
): ReadinessItem {
  if (screenedTs == null) {
    return { key: "screening", label: "readinessScreeningCurrent", state: "missing" };
  }
  const ageDays = (now - screenedTs) / 86_400_000;
  const stale = ageDays > maxAgeDays;
  return {
    key: "screening",
    label: stale ? "readinessScreeningStale" : "readinessScreeningCurrent",
    state: stale ? "warn" : "ok",
    detail: stale ? "readinessScreeningStale" : undefined,
  };
}

/** Roll a set of items up into one verdict:
 *  - `blocked` if ANY item is `missing` (a required input is absent);
 *  - else `review` if ANY item is `warn` (a soft caveat);
 *  - else `ready`.
 *  `na` items are inert — they neither block nor downgrade. `blockers` is the
 *  list of missing item labels, so the caller can say exactly what's needed. */
export function deriveReadiness(items: ReadinessItem[]): ReadinessSummary {
  const blockers = items.filter((i) => i.state === "missing").map((i) => i.label);
  const hasWarn = items.some((i) => i.state === "warn");
  const state: ReadinessSummary["state"] =
    blockers.length > 0 ? "blocked" : hasWarn ? "review" : "ready";
  return { state, items, blockers };
}
