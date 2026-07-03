import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { globalSearch, type SearchGroup, type SearchHit, type SearchHitType } from "../api";
import { formatDate } from "../lib/format";
import { setJump, type JumpTarget } from "../lib/jump";
import { setPrefill } from "../lib/prefill";
import { useRouter, type Route } from "../router";
import { useStore } from "../store";
import { IconSearch } from "./icons";

const MIN_CHARS = 2;
const DEBOUNCE_MS = 250;

/** Where each result type lives (its listing page) and how it deep-links. */
const PAGE_OF: Record<SearchHitType, Route> = {
  customer: "customers",
  case: "cases",
  alert: "alerts",
  watchlist: "watchlist",
  transaction: "transactions",
  screening: "history",
};
const JUMP_OF: Record<SearchHitType, JumpTarget> = {
  customer: "customers",
  case: "cases",
  alert: "alerts",
  watchlist: "watchlist",
  transaction: "transactions",
  screening: "historySubject",
};
const GROUP_LABEL_KEY: Record<SearchHitType, string> = {
  customer: "navCustomers",
  case: "navCases",
  alert: "navAlerts",
  watchlist: "navWatchlist",
  transaction: "navTransactions",
  screening: "searchGroupScreenings",
};

/** Flattened option list: every hit plus the trailing "screen this" action,
 *  so keyboard navigation walks one linear sequence. */
type Option = { kind: "hit"; hit: SearchHit } | { kind: "screen-new" };

/** Topbar search over the gateway's unified /search endpoint (ADR 0009):
 *  customers, cases, alerts, watchlist entries, transactions and screening
 *  runs, grouped with true totals. ⌘K / Ctrl+K focuses the input; arrows +
 *  Enter select; every hit deep-links via lib/jump. */
export function GlobalSearch() {
  const { t, i18n } = useTranslation();
  const { settings } = useStore();
  const { navigate } = useRouter();

  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<SearchGroup[]>([]);
  const [settled, setSettled] = useState(false); // a response for the current query landed
  const [active, setActive] = useState(-1); // -1 = nothing highlighted
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0); // out-of-order response guard

  const needle = q.trim();
  const isActive = needle.length >= MIN_CHARS;

  // ⌘K / Ctrl+K focuses the search from anywhere in the app.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Close when clicking outside the search box.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // One debounced server call per query; stale responses are dropped.
  useEffect(() => {
    if (!isActive) {
      setGroups([]);
      setSettled(false);
      setActive(-1);
      return;
    }
    const seq = ++seqRef.current;
    setSettled(false);
    const handle = setTimeout(async () => {
      try {
        const res = await globalSearch(needle);
        if (seqRef.current !== seq) return; // a newer query is in flight / landed
        setGroups(res.groups);
        setSettled(true);
        setActive(-1);
      } catch {
        if (seqRef.current === seq) {
          setGroups([]); // gateway hiccup: keep the box usable
          setSettled(true);
        }
      }
    }, DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [needle, isActive]);

  const shown = useMemo(() => groups.filter((g) => g.hits.length > 0), [groups]);
  const options = useMemo<Option[]>(
    () => [
      ...shown.flatMap((g) => g.hits.map<Option>((hit) => ({ kind: "hit", hit }))),
      { kind: "screen-new" },
    ],
    [shown],
  );
  const noHits = shown.length === 0;

  function pick(action: () => void) {
    setQ("");
    setOpen(false);
    setActive(-1);
    action();
  }

  const openHit = (hit: SearchHit) =>
    pick(() => {
      const jumpId = hit.type === "screening" ? hit.title : hit.id;
      setJump(JUMP_OF[hit.type], jumpId, hit.title);
      navigate(PAGE_OF[hit.type]);
    });

  const screenNew = () =>
    pick(() => {
      setPrefill({
        name: needle,
        limit: settings.defaultLimit,
        source: "adhoc",
      });
      navigate("screening");
    });

  const activate = (opt: Option) => (opt.kind === "hit" ? openHit(opt.hit) : screenNew());

  const openListing = (type: SearchHitType) => pick(() => navigate(PAGE_OF[type], { q: needle }));

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      setOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (!isActive) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      const delta = e.key === "ArrowDown" ? 1 : -1;
      // Cycle through [-1 (none), 0 .. last]: down from the last wraps to
      // none, up from none lands on the last option.
      const states = options.length + 1;
      setActive((i) => ((i + 1 + delta + states) % states) - 1);
      return;
    }
    if (e.key === "Enter") {
      const opt = options[active] ?? options[0];
      if (opt) activate(opt);
    }
  }

  // Option index → stable DOM id for aria-activedescendant.
  let optIndex = -1;
  const nextOptId = () => `gs-opt-${++optIndex}`;

  const kbdHint = /mac/i.test(navigator.platform) ? "⌘K" : "Ctrl K";

  return (
    <div className="topsearch" ref={rootRef}>
      <IconSearch />
      <input
        ref={inputRef}
        value={q}
        placeholder={t("searchPlaceholder")}
        aria-label={t("search")}
        aria-controls="gs-listbox"
        aria-activedescendant={active >= 0 ? `gs-opt-${active}` : undefined}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      <span className="k">{kbdHint}</span>

      {open && isActive && (
        <div className="searchpanel" id="gs-listbox" role="listbox" aria-label={t("search")}>
          {shown.map((g) => (
            <div key={g.type}>
              <div className="sp-group">
                <span>{t(GROUP_LABEL_KEY[g.type])}</span>
                {g.total > g.hits.length && (
                  <button type="button" className="sp-more" onClick={() => openListing(g.type)}>
                    {t("searchMore", { n: g.total - g.hits.length })}
                  </button>
                )}
              </div>
              {g.hits.map((hit) => {
                const id = nextOptId();
                const idx = optIndex;
                return (
                  <button
                    key={`${hit.type}:${hit.id}`}
                    id={id}
                    type="button"
                    role="option"
                    aria-selected={active === idx}
                    className={`sp-item${active === idx ? " is-active" : ""}`}
                    onClick={() => openHit(hit)}
                  >
                    <span className="sp-name">{hit.title}</span>
                    <span>{hitContext(hit, t)}</span>
                    <span className="sp-meta">{hitMeta(hit, i18n.language)}</span>
                  </button>
                );
              })}
            </div>
          ))}
          {noHits && settled && (
            <div className="sp-empty">{t("searchNoResults", { q: needle })}</div>
          )}
          {(() => {
            const id = nextOptId();
            const idx = optIndex;
            return (
              <button
                id={id}
                type="button"
                role="option"
                aria-selected={active === idx}
                className={`sp-item${active === idx ? " is-active" : ""}`}
                onClick={screenNew}
              >
                <span className="sp-name">{t("searchScreenNew", { q: needle })}</span>
                <span className="sp-meta">↵</span>
              </button>
            );
          })()}
        </div>
      )}
    </div>
  );
}

/** Second column: what state the record is in, in the user's language. */
function hitContext(hit: SearchHit, t: (k: string, o?: Record<string, unknown>) => string): string {
  switch (hit.type) {
    case "customer":
      return t(`custStatus_${hit.status}`);
    case "case":
      return t(`status_${hit.status}`);
    case "alert":
      return `${t(`alSeverity_${hit.severity}`)} · ${t(`alTypology_${hit.typology}`)}`;
    case "watchlist":
      return t(hit.status === "active" ? "wlStatusActive" : "wlStatusInactive");
    case "transaction":
      return `${(hit.amount ?? 0).toLocaleString()} ${hit.currency ?? ""} · ${hit.channel ?? ""}`;
    case "screening":
      return `${t(`risk_${hit.risk}`)} · ${t("searchCandidates", { n: hit.total ?? 0 })}`;
  }
}

/** Trailing mono column: the identifier an analyst would quote. */
function hitMeta(hit: SearchHit, lang: string): string {
  if (hit.type === "screening") return formatDate(hit.ts, lang);
  if (hit.type === "watchlist") return hit.id;
  return hit.ref ?? hit.id;
}
