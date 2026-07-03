import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { logout, roles, username } from "../auth";
import { activeCaseCount } from "../lib/cases";
import { hashParams } from "../lib/route";
import { nextTheme, resolveTheme } from "../lib/theme";
import { getTrail, reconcileTrail, resetToRooted } from "../lib/trail";
import { useRouter, type Route } from "../router";
import { useStore } from "../store";
import { AssistantPanel } from "./AssistantPanel";
import { GlobalSearch } from "./GlobalSearch";
import { HelpOverlay } from "./HelpOverlay";
import { LanguageToggle } from "./LanguageToggle";
import { NotificationsBell } from "./NotificationsBell";
import { Drawer, Tooltip } from "./ui";
import {
  IconActivity,
  IconAlert,
  IconChart,
  IconChevron,
  IconClock,
  IconDashboard,
  IconFolder,
  IconGlobe,
  IconLayers,
  IconList,
  IconMonitor,
  IconNetwork,
  IconMoon,
  IconSearch,
  IconSettings,
  IconShield,
  IconSparkle,
  IconSun,
  IconUpload,
  IconUsers,
} from "./icons";

type NavItem = {
  route: Route;
  labelKey: string;
  Icon: typeof IconDashboard;
  /** Hidden from the sidebar unless the signed-in user has the admin role.
   *  (The server enforces the same gate — this is ergonomics, not security.) */
  adminOnly?: boolean;
};
type NavGroup = { labelKey: string; items: NavItem[] };

const NAV_GROUPS: NavGroup[] = [
  {
    labelKey: "navGroupWork",
    items: [
      { route: "dashboard", labelKey: "navDashboard", Icon: IconDashboard },
      { route: "assistant-workspace", labelKey: "navAssistant", Icon: IconSparkle },
      { route: "alerts", labelKey: "navAlerts", Icon: IconAlert },
      { route: "cases", labelKey: "navCases", Icon: IconFolder },
      { route: "ctr", labelKey: "navCtr", Icon: IconClock },
    ],
  },
  {
    labelKey: "navGroupInvestigation",
    items: [
      { route: "customers", labelKey: "navCustomers", Icon: IconUsers },
      { route: "transactions", labelKey: "navTransactions", Icon: IconActivity },
      { route: "query", labelKey: "navQuery", Icon: IconLayers },
      { route: "network", labelKey: "navNetwork", Icon: IconNetwork },
      { route: "screening", labelKey: "navScreening", Icon: IconSearch },
      { route: "batch", labelKey: "navBatch", Icon: IconLayers },
      { route: "history", labelKey: "navHistory", Icon: IconClock },
    ],
  },
  {
    labelKey: "navGroupReference",
    items: [
      { route: "watchlist", labelKey: "navWatchlist", Icon: IconList },
      { route: "analytics", labelKey: "navAnalytics", Icon: IconChart },
      { route: "bi", labelKey: "navBI", Icon: IconGlobe, adminOnly: true },
    ],
  },
  {
    labelKey: "navGroupAdmin",
    items: [
      { route: "users", labelKey: "navUsers", Icon: IconShield, adminOnly: true },
      { route: "integration", labelKey: "navIntegration", Icon: IconUpload, adminOnly: true },
      { route: "sanctions", labelKey: "navSanctions", Icon: IconShield, adminOnly: true },
      { route: "system", labelKey: "navSystemHealth", Icon: IconActivity, adminOnly: true },
      { route: "assistant", labelKey: "navAssistantAdmin", Icon: IconSparkle, adminOnly: true },
      { route: "settings", labelKey: "navSettings", Icon: IconSettings },
    ],
  },
];

/** Two-letter initials for the avatar, derived from the signed-in username. */
function initials(name: string): string {
  const parts = name.split(/[.\s_-]+/).filter(Boolean);
  const letters =
    parts.length >= 2 ? parts[0][0] + parts[1][0] : name.replace(/[^a-zA-Z]/g, "").slice(0, 2);
  return (letters || name.slice(0, 2)).toUpperCase();
}

function NavList({
  route,
  isAdmin,
  openCases,
  collapsed,
  onToggleGroup,
  onNavigate,
}: {
  route: Route;
  isAdmin: boolean;
  openCases: number;
  collapsed: Set<string>;
  onToggleGroup: (labelKey: string) => void;
  onNavigate: (route: Route) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {NAV_GROUPS.map((group) => {
        const isCollapsed = collapsed.has(group.labelKey);
        return (
          <div key={group.labelKey}>
            <button
              type="button"
              className="navgroup navgroup-btn"
              aria-expanded={!isCollapsed}
              onClick={() => onToggleGroup(group.labelKey)}
            >
              <span>{t(group.labelKey)}</span>
              <IconChevron className={isCollapsed ? "" : "open"} />
            </button>
            {!isCollapsed &&
              group.items
                .filter((item) => !item.adminOnly || isAdmin)
                .map(({ route: r, labelKey, Icon }) => {
                  const active = r === route;
                  return (
                    <button
                      key={r}
                      type="button"
                      onClick={() => onNavigate(r)}
                      aria-current={active ? "page" : undefined}
                      className={`navitem${active ? " on" : ""}`}
                    >
                      <Icon />
                      <span>{t(labelKey)}</span>
                      {r === "cases" && openCases > 0 && (
                        <span className="badge amber">{openCases}</span>
                      )}
                    </button>
                  );
                })}
          </div>
        );
      })}
    </>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { route, navigate } = useRouter();
  const { cases, settings, updateSettings } = useStore();
  const openCases = activeCaseCount(cases);
  const user = username();
  const userRoles = roles();
  const roleLabel = userRoles.join(", ") || "—";
  const isAdmin = userRoles.includes("admin");
  // Topbar quick-toggle cycles light -> dark -> system (BF-27 / #154); Settings'
  // picker stays authoritative for the same `settings.theme`.
  const themePref = settings.theme;
  const ThemeIcon = themePref === "system" ? IconMonitor : themePref === "dark" ? IconMoon : IconSun;
  // Name the current mode and, on "system", the OS-resolved scheme it follows.
  const themeModeLabel = t(`theme_${themePref}`);
  const themeToggleLabel =
    themePref === "system"
      ? t("toggleThemeSystem", { resolved: t(`theme_${resolveTheme("system")}`) })
      : t("toggleThemeMode", { mode: themeModeLabel });
  const mainRef = useRef<HTMLElement | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [navOpen, setNavOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    if (typeof main.scrollTo === "function") {
      main.scrollTo(0, 0);
    } else {
      main.scrollTop = 0;
    }
  }, [route]);

  // Keep the wayfinding trail honest with the URL (#199): a forward hop appends
  // a page crumb, browser back/forward truncates to the matching ancestor. A
  // top-level nav (below) resets first, so this just confirms its single leaf.
  // On a COLD landing (refresh / deep link) the persisted trail is empty, so a
  // non-dashboard page would show no breadcrumb at all — seed a Dashboard root
  // there so every screen is anchored to a get-me-home ancestor.
  useEffect(() => {
    const params = hashParams();
    const p = params.toString() ? Object.fromEntries(params) : undefined;
    if (getTrail().length === 0 && route !== "dashboard") resetToRooted(route, p);
    else reconcileTrail(route, p);
  }, [route]);

  // Per-page browser-tab title (issue #362): every tab used to read the static
  // "Vannor — Compliance Console", so juggling tabs (and screen-sharing with a
  // manager) was guesswork and browser history was useless. Derive the label
  // from the nav config; fall back to the brand.
  useEffect(() => {
    const labelKey = NAV_GROUPS.flatMap((g) => g.items).find((i) => i.route === route)?.labelKey;
    document.title = labelKey ? `${t(labelKey)} · Vannor` : "Vannor";
  }, [route, t]);

  // Ctrl/⌘ + / opens the assistant from anywhere (mirrors GlobalSearch's ⌘K).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "/") {
        e.preventDefault();
        setAssistantOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function toggleGroup(labelKey: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(labelKey)) next.delete(labelKey);
      else next.add(labelKey);
      return next;
    });
  }

  // Top-level navigation (sidebar, brand, bell, settings) seeds a Dashboard-
  // rooted trail, so a non-dashboard screen always shows "Command Center ›
  // <page>" and the dashboard itself stays a single (hidden) crumb (#199).
  function navTop(to: Route) {
    resetToRooted(to);
    navigate(to);
  }

  function navigateFromNav(nextRoute: Route) {
    navTop(nextRoute);
    setNavOpen(false);
  }

  return (
    <div className="app">
      {/* Skip link: first in the tab order so keyboard users can jump past the
          top bar + sidebar straight to the page content (issue #110). */}
      <a href="#main-content" className="skip-link">
        {t("skipToContent")}
      </a>

      {/* Top bar */}
      <header className="topbar">
        <button
          type="button"
          className="iconbtn mobile-nav-trigger"
          onClick={() => setNavOpen(true)}
          aria-label={t("openNav")}
        >
          <span className="hamburger-icon" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        </button>

        <button
          type="button"
          className="brand"
          onClick={() => navTop("dashboard")}
          aria-label={t("appTitle")}
        >
          <span className="mark">M</span>
          <span>
            <span className="bt">{t("appTitle")}</span>
            <span className="bs">{t("consoleSubtitle")}</span>
          </span>
        </button>

        <GlobalSearch />

        <div className="topactions">
          <Tooltip label={t("assistantTriggerTitle")} placement="bottom">
            <button
              type="button"
              className="btn ghost sm assistant-trigger"
              onClick={() => setAssistantOpen(true)}
              aria-label={t("assistantOpen")}
            >
              <IconSparkle />
              <span className="assistant-trigger-label">{t("assistantTitle")}</span>
            </button>
          </Tooltip>
          <LanguageToggle />
          <Tooltip label={themeToggleLabel} placement="bottom">
            <button
              type="button"
              className="iconbtn"
              data-testid="theme-toggle"
              onClick={() => updateSettings({ theme: nextTheme(themePref) })}
              aria-label={themeToggleLabel}
            >
              <ThemeIcon />
            </button>
          </Tooltip>
          <NotificationsBell />
          <Tooltip label={t("tipSettings")} placement="bottom">
            <button
              type="button"
              className="iconbtn"
              onClick={() => navTop("settings")}
              aria-label={t("navSettings")}
            >
              <IconSettings />
            </button>
          </Tooltip>
          <div className="user" data-testid="userbar">
            <span className="avatar">{initials(user)}</span>
            <span>
              <span className="un">{user}</span>
              <span className="ur" style={{ display: "block" }}>
                {roleLabel}
              </span>
            </span>
          </div>
          <button type="button" className="btn ghost sm" onClick={logout}>
            {t("logout")}
          </button>
        </div>
      </header>

      {/* Sidebar */}
      <aside className="sidebar">
        <NavList
          route={route}
          isAdmin={isAdmin}
          openCases={openCases}
          collapsed={collapsed}
          onToggleGroup={toggleGroup}
          onNavigate={navigateFromNav}
        />

        <div className="sidefoot">
          <div className="envpill">
            <span className="pdot" />
            {t("systemsOperational")}
          </div>
          <div style={{ marginTop: 9 }}>v0.9.0 · On-Premise · Regulated</div>
        </div>
      </aside>

      {navOpen && (
        <Drawer title={t("openNav")} ariaLabel={t("openNav")} width={340} onClose={() => setNavOpen(false)}>
          <nav className="drawer-nav">
            <NavList
              route={route}
              isAdmin={isAdmin}
              openCases={openCases}
              collapsed={collapsed}
              onToggleGroup={toggleGroup}
              onNavigate={navigateFromNav}
            />
          </nav>
        </Drawer>
      )}

      {/* Main */}
      <main className="main" id="main-content" tabIndex={-1} ref={mainRef}>
        <div className="page">{children}</div>
      </main>

      {/* Floating help launcher — hover/focus reveals links to the standalone
          Documentation and Features pages. Pinned bottom-inline-start so it
          clears the assistant FAB (bottom-inline-end). */}
      <HelpOverlay />

      {/* Floating assistant launcher — always reachable, hidden while the panel
          is open. Mirrors the topbar trigger (issue #195). */}
      {!assistantOpen && route !== "assistant-workspace" && (
        <button
          type="button"
          className="assistant-fab"
          onClick={() => setAssistantOpen(true)}
          aria-label={t("assistantOpen")}
          title={t("assistantTriggerTitle")}
        >
          <IconSparkle />
        </button>
      )}

      {/* Assistant chat — mounted persistently so the conversation survives
          close/reopen; only the drawer visibility toggles (ADR 0012). */}
      <AssistantPanel open={assistantOpen} onClose={() => setAssistantOpen(false)} />
    </div>
  );
}
