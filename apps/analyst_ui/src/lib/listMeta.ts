/** List/dataset code → analyst-readable metadata (issue #308). A screening hit,
 *  case or alert shows bare codes ("us_ofac_sdn", "eu_fsf", "gb_fcdo_sanctions")
 *  that mean nothing to a non-expert: this module turns a code into its human
 *  title, a category tone, and — the point of the feature — WHAT BEING ON THE
 *  LIST MEANS for AML (escalate vs enhanced diligence vs informational).
 *
 *  The metadata comes from the gateway's `GET /sanctions/lists` (sister issue
 *  #307), fetched ONCE and cached module-wide so a popover is instant and the
 *  endpoint is hit once per session regardless of how many chips render. If the
 *  endpoint is unavailable (403/503 — e.g. #307 not merged yet) the helpers fall
 *  back to a humanized code + a category-default blurb, so a chip is never bare.
 */
import { useEffect, useState } from "react";
import { listSanctionsLists, type ListCategory, type ListInfo } from "../api";
import { humanizeKey } from "./format";

export type ListTone = "red" | "amber" | "purple" | "blue" | "gray";

/** Category → chip tone. Sanctions are prohibitive (red), PEP is elevated
 *  diligence (amber); the rest are informational/contextual. Mirrors the topic
 *  severity colouring so the two chip families read consistently. */
const CATEGORY_TONE: Record<ListCategory, ListTone> = {
  sanctions: "red",
  wanted: "red",
  pep: "amber",
  regulatory: "blue",
  adverse_media: "purple",
  other: "gray",
};

export function categoryTone(category: ListCategory): ListTone {
  return CATEGORY_TONE[category] ?? "gray";
}

/** i18n key for a category label ("sanctions" → "listCat_sanctions"). */
export function categoryLabelKey(category: ListCategory): string {
  return `listCat_${category}`;
}

/** i18n key for the category-default "what it means" blurb, used when a code is
 *  unknown or the metadata hasn't loaded ("pep" → "listMeaningDefault_pep"). */
export function categoryMeaningKey(category: ListCategory): string {
  return `listMeaningDefault_${category}`;
}

/** A title for a code that has no metadata: humanized, never the raw snake_case.
 *  "us_ofac_sdn" → "Us Ofac Sdn", "demo_local_blacklist" → "Demo Local Blacklist". */
export function humanizeListCode(code: string): string {
  return humanizeKey(code);
}

/** Best-effort guess of a category from a bare code, so an unknown list still
 *  gets a sensible tone/blurb. Keyword heuristic only — real titles/meanings
 *  come from the endpoint. Defaults to "other". */
export function guessCategory(code: string): ListCategory {
  const c = code.toLowerCase();
  if (/(ofac|sdn|sanction|sanctions|fsf|consolidated|sema|sanctioned)/.test(c)) return "sanctions";
  if (/(pep|politically|interpol_pep)/.test(c)) return "pep";
  if (/(wanted|interpol|fugitive|most_wanted)/.test(c)) return "wanted";
  if (/(adverse|media|press)/.test(c)) return "adverse_media";
  if (/(regulat|debar|fca|sec|finra|enforcement)/.test(c)) return "regulatory";
  return "other";
}

/** A resolved view of a list code — always populated, whether from real metadata
 *  or a humanized fallback. `known` is false when no metadata matched the code. */
export interface ResolvedList {
  name: string;
  title: string;
  category: ListCategory;
  tone: ListTone;
  description?: string | null;
  meaning?: string | null;
  authority?: string | null;
  entityCount?: number | null;
  lastExport?: number | null;
  sourceUrl?: string | null;
  known: boolean;
}

/** Resolve a code against (possibly null) metadata. When the code is unknown or
 *  metadata is still loading, synthesize a humanized fallback + guessed category
 *  so the chip + popover are never empty. */
export function resolveList(code: string, meta: Map<string, ListInfo> | null): ResolvedList {
  const info = meta?.get(code);
  if (info) {
    return {
      name: info.name,
      title: info.title || humanizeListCode(info.name),
      category: info.category,
      tone: categoryTone(info.category),
      description: info.description,
      meaning: info.meaning,
      authority: info.authority,
      entityCount: info.entityCount,
      lastExport: info.lastExport,
      sourceUrl: info.sourceUrl,
      known: true,
    };
  }
  const category = guessCategory(code);
  return {
    name: code,
    title: humanizeListCode(code),
    category,
    tone: categoryTone(category),
    known: false,
  };
}

// --- module-level cache + hook ------------------------------------------------
// One fetch per session, shared across every ListBadge. We cache the in-flight
// promise too, so a burst of chips mounting together coalesces into one request.

let cache: Map<string, ListInfo> | null = null;
let inflight: Promise<Map<string, ListInfo>> | null = null;

function indexByName(rows: ListInfo[]): Map<string, ListInfo> {
  const m = new Map<string, ListInfo>();
  for (const r of rows) m.set(r.name, r);
  return m;
}

/** Fetch + index the list metadata once. Resolves to an empty map (never throws)
 *  when the endpoint is unavailable, so callers degrade gracefully. */
export async function loadListMeta(): Promise<Map<string, ListInfo>> {
  if (cache) return cache;
  if (inflight) return inflight;
  // Wrap in Promise.resolve().then so a synchronous throw (e.g. the endpoint not
  // existing / a mocked-out api module without listSanctionsLists) is caught here
  // and degrades to an empty map, exactly like a 403/503.
  inflight = Promise.resolve()
    .then(() => listSanctionsLists())
    // #307/#310 contract: the endpoint returns a `ListsResponse` object
    // ({ lists, total, coverageVerified }); the popover cache only needs the
    // rows. `total`/`coverageVerified` are ignored here (surfaced by the
    // explorer page, not the chip popover).
    .then((res) => {
      cache = indexByName(res.lists);
      return cache;
    })
    .catch(() => {
      // 403/503/network/absent — degrade to humanized codes for the session.
      cache = new Map();
      return cache;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Test-only: reset the module cache so each test starts clean. */
export function __resetListMetaCache(): void {
  cache = null;
  inflight = null;
}

/** React hook: returns the cached list-metadata map (null until the first load
 *  resolves). Fetches once per session; every consumer shares the same cache, so
 *  a page full of chips triggers a single request. Safe before the endpoint
 *  lands — a failure yields an empty map and `resolveList` falls back. */
export function useListMeta(): Map<string, ListInfo> | null {
  const [meta, setMeta] = useState<Map<string, ListInfo> | null>(cache);
  useEffect(() => {
    if (cache) {
      setMeta(cache);
      return;
    }
    let alive = true;
    void loadListMeta().then((m) => {
      if (alive) setMeta(m);
    });
    return () => {
      alive = false;
    };
  }, []);
  return meta;
}
