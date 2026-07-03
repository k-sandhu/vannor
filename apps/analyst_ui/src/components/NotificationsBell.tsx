import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listNotifications, type NotificationItem, type NotificationsResult } from "../api";
import { formatDate } from "../lib/format";
import { setJump, type JumpTarget } from "../lib/jump";
import { useRouter, type Route } from "../router";
import { IconBell } from "./icons";
import { Tooltip } from "./ui";

/** A notification's deep-link descriptor `type` → the jump target + the route it
 *  lands on. Mirrors GlobalSearch's PAGE_OF / JUMP_OF so a notification deep-links
 *  exactly like a search hit (`case` selects the case, `alert` the alert). */
const JUMP_OF: Record<string, JumpTarget> = {
  case: "cases",
  alert: "alerts",
};
const PAGE_OF: Record<string, Route> = {
  case: "cases",
  alert: "alerts",
};

/** Severity → a tone class for the leading marker (reuses the risk token pairs). */
const SEVERITY_TONE: Record<string, string> = {
  critical: "red",
  high: "red",
  medium: "amber",
  low: "muted",
};

/** localStorage key for the client-side "seen" marker. The server holds no
 *  read/unread state (bounded first slice, #303) — we mark the feed seen when the
 *  popover opens so the dot reflects *new since last look*, not total.
 *
 *  We track the **set of seen item keys**, not a wall-clock timestamp. An item's
 *  `ts` is a *deadline* for due-soon/overdue/SAR items, which is in the FUTURE —
 *  comparing it to `Date.now()` left such items perpetually "unread" even right
 *  after opening the popover. A stable per-item key (kind + record) is compared
 *  to what we've already shown, so opening always clears the dot. */
const SEEN_KEY = "aml.analyst.notifications.seenKeys.v1";

/** Stable identity for an item: its kind + the record it points at. Independent
 *  of the (future) deadline `ts`, so "seen" survives a deadline ticking closer. */
function itemKey(n: NotificationItem): string {
  return `${n.type}:${n.target.type}:${n.target.id}`;
}

function readSeenKeys(): Set<string> {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function writeSeenKeys(keys: Set<string>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...keys]));
  } catch {
    /* private mode / quota — the dot just falls back to showing for all items */
  }
}

/** Topbar bell with a notifications popover (#303). Replaces the bare bell→Alerts
 *  navigation: it lists the caller's derived feed (each item deep-links via
 *  `lib/jump`), keeps an unread-ish count dot, and still offers a "view all
 *  alerts" affordance in the footer. Polls on open (no real-time push yet). */
export function NotificationsBell() {
  const { t, i18n } = useTranslation();
  const { navigate } = useRouter();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<NotificationsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [seenKeys, setSeenKeys] = useState<Set<string>>(() => readSeenKeys());
  const rootRef = useRef<HTMLDivElement | null>(null);

  const items = data?.items ?? [];
  const count = data?.count ?? 0;
  // "New since last look": items whose stable key we have not yet marked seen. A
  // fresh client (empty set) treats every item as new so the dot shows on arrival;
  // opening the popover records the current keys, so the dot then clears — even for
  // future-deadline items (the old wall-clock `ts > seenTs` left those stuck unread).
  const unseen = items.filter((n) => !seenKeys.has(itemKey(n))).length;
  const showDot = data === null ? false : unseen > 0;

  async function load(): Promise<NotificationsResult | null> {
    setLoading(true);
    setError(false);
    try {
      const res = await listNotifications();
      setData(res);
      return res;
    } catch {
      setError(true);
      return null;
    } finally {
      setLoading(false);
    }
  }

  // Mark every item currently in the feed as seen, so the dot clears on open.
  function markSeen(res: NotificationsResult | null) {
    if (!res) return;
    setSeenKeys((prev) => {
      const next = new Set(prev);
      for (const n of res.items) next.add(itemKey(n));
      writeSeenKeys(next);
      return next;
    });
  }

  // Fetch once on mount so the dot reflects state before the popover is opened.
  useEffect(() => {
    void load();
  }, []);

  // Opening the popover (re)loads the feed and marks the loaded items seen — so
  // the dot reflects new-since-last-look, and always clears after a look.
  function toggle() {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        void load().then(markSeen);
      }
      return next;
    });
  }

  // Click-outside + Escape close.
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function openItem(n: NotificationItem) {
    const target = JUMP_OF[n.target.type];
    const route = PAGE_OF[n.target.type];
    if (target && route) {
      setJump(target, n.target.id, n.target.label ?? null);
      navigate(route);
    }
    setOpen(false);
  }

  function viewAllAlerts() {
    setOpen(false);
    navigate("alerts");
  }

  return (
    <div className="notif-root" ref={rootRef}>
      <Tooltip label={t("tipNotificationsBell")} placement="bottom">
        <button
          type="button"
          className="iconbtn"
          onClick={toggle}
          aria-label={t("alertNotifications")}
          aria-haspopup="true"
          aria-expanded={open}
          data-testid="notifications-bell"
        >
          <IconBell />
          {showDot && (
            <span className="dot" data-testid="alert-notification-dot">
              <span className="sr-only">{t("notifUnread", { n: unseen })}</span>
            </span>
          )}
        </button>
      </Tooltip>

      {open && (
        <div className="notif-pop" role="menu" aria-label={t("notifTitle")} data-testid="notifications-popover">
          <div className="notif-pop-head">
            <span className="notif-pop-title">{t("notifTitle")}</span>
            {count > 0 && <span className="badge muted">{count}</span>}
          </div>

          <div className="notif-pop-body">
            {loading && items.length === 0 && (
              <div className="notif-empty">{t("loading")}</div>
            )}
            {error && <div className="notif-empty">{t("notifError")}</div>}
            {!loading && !error && items.length === 0 && (
              <div className="notif-empty">{t("notifEmpty")}</div>
            )}
            {items.map((n, i) => (
              <button
                type="button"
                key={`${n.type}-${n.target.id}-${i}`}
                className="notif-item"
                role="menuitem"
                onClick={() => openItem(n)}
                data-testid="notification-item"
              >
                <span className={`notif-marker ${SEVERITY_TONE[n.severity] ?? "muted"}`} aria-hidden="true" />
                <span className="notif-item-body">
                  <span className="notif-item-title">
                    {t(n.titleKey, n.titleArgs)}
                  </span>
                  {n.detail && <span className="notif-item-detail">{n.detail}</span>}
                </span>
                <span className="notif-item-ts">{formatDate(n.ts, i18n.language)}</span>
              </button>
            ))}
          </div>

          <div className="notif-pop-foot">
            <button type="button" className="btn ghost sm" onClick={viewAllAlerts}>
              {t("notifViewAllAlerts")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
