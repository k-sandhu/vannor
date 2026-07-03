import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const auth = vi.hoisted(() => ({ roles: ["analyst_l1"] as string[] }));
vi.mock("../auth", () => ({
  logout: vi.fn(),
  roles: () => auth.roles,
  username: () => "analyst1",
}));

const navigate = vi.fn();
const router = vi.hoisted(() => ({ route: "dashboard" }));
vi.mock("../router", () => ({
  useRouter: () => ({ route: router.route, navigate }),
}));

const store = vi.hoisted(() => ({
  settings: { theme: "light" as "light" | "dark" | "system" },
  updateSettings: vi.fn((patch: { theme?: "light" | "dark" | "system" }) => {
    if (patch.theme) store.settings.theme = patch.theme;
  }),
}));
vi.mock("../store", () => ({
  useStore: () => ({
    analytics: { openAlerts: 3 },
    cases: [
      { id: "c1", status: "open" },
      { id: "c2", status: "in_review" },
      { id: "c3", status: "escalated" },
      { id: "c4", status: "confirmed" },
      { id: "c5", status: "cleared" },
    ],
    settings: store.settings,
    updateSettings: store.updateSettings,
  }),
}));

// The assistant panel is mounted by the shell; keep it hermetic (unavailable →
// no socket, no network) so these tests focus on the shell's launchers.
vi.mock("../api", () => ({
  getAssistantConfig: vi.fn(async () => ({ model: "", enabled: false, available: false })),
  openAssistantSocket: vi.fn(),
  listAssistantConversations: vi.fn(async () => []),
  getAssistantConversationMessages: vi.fn(async () => []),
  // The bell popover loads the feed on mount/open; one critical-alert item so the
  // shell test sees the dot + a deep-linkable entry without over-specifying.
  listNotifications: vi.fn(async () => ({
    count: 1,
    items: [
      {
        type: "critical_alert",
        severity: "critical",
        titleKey: "notifCriticalAlert",
        titleArgs: { ref: "ALRT-0001" },
        detail: "Acme Trading",
        ts: 1_700_000_000_000,
        target: { type: "alert", id: "a1", ref: "ALRT-0001", label: "Acme Trading" },
      },
    ],
  })),
}));

import "../i18n";
import { clearTrail, getTrail } from "../lib/trail";
import { AppShell } from "./AppShell";

describe("AppShell wayfinding", () => {
  beforeEach(() => {
    auth.roles = ["analyst_l1"];
    router.route = "dashboard";
    navigate.mockReset();
    store.settings.theme = "light";
    store.updateSettings.mockClear();
    sessionStorage.clear();
    clearTrail();
  });

  it("seeds a Dashboard-rooted trail on a cold landing so a non-dashboard page shows breadcrumbs (#199)", () => {
    // Cold landing: empty persisted trail + a deep link straight to a sub-page.
    router.route = "cases";
    render(<AppShell>content</AppShell>);
    // The page is anchored to a get-me-home Dashboard crumb (length 2 → the
    // Breadcrumbs component renders, instead of nothing on a length-1 trail).
    expect(getTrail().map((c) => c.route)).toEqual(["dashboard", "cases"]);
  });

  it("leaves the dashboard itself a single (hidden) crumb on a cold landing", () => {
    router.route = "dashboard";
    render(<AppShell>content</AppShell>);
    expect(getTrail().map((c) => c.route)).toEqual(["dashboard"]);
  });

  it("sets a per-page browser-tab title so tabs are distinguishable (#362)", () => {
    router.route = "cases";
    render(<AppShell>content</AppShell>);
    expect(document.title).toBe("Cases · Vannor");
  });

  it("groups navigation by work, investigation, reference, and administration with role gating", async () => {
    const user = userEvent.setup();
    render(<AppShell>content</AppShell>);

    expect(screen.getByRole("button", { name: "Work" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Investigation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reference" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Administration" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Alert inbox" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assistant" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Users & roles" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Data integration" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assistant settings" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Settings" }).length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "Reference" }));
    expect(screen.queryByRole("button", { name: "Watchlist" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Analytics" })).not.toBeInTheDocument();
  });

  it("opens a notifications popover from the bell and keeps a 'view all alerts' affordance (#303)", async () => {
    const user = userEvent.setup();
    render(<AppShell>content</AppShell>);

    const bell = screen.getByRole("button", { name: "Alert notifications" });
    // The dot reflects unseen notifications loaded on mount.
    expect(await screen.findByTestId("alert-notification-dot")).toBeInTheDocument();

    // Clicking the bell opens the popover (it no longer navigates straight to Alerts).
    await user.click(bell);
    expect(await screen.findByTestId("notifications-popover")).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalledWith("alerts");

    // The footer still offers the old bell→Alerts navigation.
    await user.click(screen.getByRole("button", { name: "View all alerts" }));
    expect(navigate).toHaveBeenCalledWith("alerts");
  });

  it("routes the left-nav Assistant item to the full-screen workspace", async () => {
    const user = userEvent.setup();
    render(<AppShell>content</AppShell>);

    await user.click(screen.getByRole("button", { name: "Assistant" }));

    expect(navigate).toHaveBeenCalledWith("assistant-workspace");
  });

  it("counts active cases in the sidebar badge", () => {
    render(<AppShell>content</AppShell>);

    const casesButton = screen.getByRole("button", { name: /Cases/i });
    expect(within(casesButton).getByText("3")).toBeInTheDocument();
  });

  it("renders a skip link that targets the focusable main content region (issue #110)", () => {
    render(<AppShell>content</AppShell>);

    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip).toHaveAttribute("href", "#main-content");

    // The link's target exists, is the <main> region, and is focusable.
    const main = document.getElementById("main-content");
    expect(main).not.toBeNull();
    expect(main?.tagName).toBe("MAIN");
    expect(main).toHaveAttribute("tabindex", "-1");
  });

  it("resets the main scroll container when the route changes (issue #200)", () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    const { rerender } = render(<AppShell>content</AppShell>);

    scrollTo.mockClear();
    router.route = "cases";
    rerender(<AppShell>content</AppShell>);

    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("opens a role-filtered drawer nav from the topbar and closes it after navigation (issue #153)", async () => {
    const user = userEvent.setup();
    render(<AppShell>content</AppShell>);

    await user.click(screen.getByRole("button", { name: "Open navigation" }));

    const drawer = await screen.findByRole("dialog", { name: "Open navigation" });
    expect(within(drawer).getByRole("button", { name: "Alert inbox" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: "Users & roles" })).not.toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: "Executive BI" })).not.toBeInTheDocument();

    await user.click(within(drawer).getByRole("button", { name: "Alert inbox" }));

    expect(navigate).toHaveBeenCalledWith("alerts");
    expect(screen.queryByRole("dialog", { name: "Open navigation" })).not.toBeInTheDocument();
  });

  it("exposes the assistant via a labeled topbar button and a floating launcher (issue #195)", async () => {
    const user = userEvent.setup();
    render(<AppShell>content</AppShell>);

    // The topbar trigger now carries a visible label, not just an icon.
    expect(screen.getAllByText("Assistant").length).toBeGreaterThanOrEqual(1);
    // Two launchers open the same panel: the topbar button and the floating FAB.
    const launchers = screen.getAllByRole("button", { name: "Open assistant" });
    expect(launchers.length).toBe(2);

    // Clicking the floating launcher opens the assistant drawer.
    await user.click(launchers[launchers.length - 1]);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("opens the assistant with the Ctrl/⌘ + / shortcut (issue #195)", async () => {
    render(<AppShell>content</AppShell>);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "/", ctrlKey: true });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("cycles the topbar theme toggle through 'system' instead of flipping light<->dark", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<AppShell>content</AppShell>);
    const toggle = () => screen.getByTestId("theme-toggle");

    // light -> dark
    await user.click(toggle());
    expect(store.updateSettings).toHaveBeenLastCalledWith({ theme: "dark" });
    rerender(<AppShell>content</AppShell>);

    // dark -> system (the previously stranded option is now reachable)
    await user.click(toggle());
    expect(store.updateSettings).toHaveBeenLastCalledWith({ theme: "system" });
    rerender(<AppShell>content</AppShell>);

    // system -> light (wraps round)
    await user.click(toggle());
    expect(store.updateSettings).toHaveBeenLastCalledWith({ theme: "light" });
  });
});
