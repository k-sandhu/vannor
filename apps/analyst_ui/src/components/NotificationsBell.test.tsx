import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NotificationsResult } from "../api";

const navigate = vi.fn();
vi.mock("../router", () => ({
  useRouter: () => ({ route: "dashboard", navigate }),
}));

const feed = vi.hoisted(() => ({ value: { count: 0, items: [] } as NotificationsResult }));
const listNotifications = vi.fn(async () => feed.value);
vi.mock("../api", () => ({
  listNotifications: () => listNotifications(),
}));

import "../i18n";
import { takeJump } from "../lib/jump";
import { NotificationsBell } from "./NotificationsBell";

const ITEMS: NotificationsResult = {
  count: 3,
  items: [
    {
      type: "sar_overdue",
      severity: "critical",
      titleKey: "notifSarOverdue",
      titleArgs: { ref: "CASE-0007" },
      detail: "Vladimir Putin",
      ts: 1_700_000_500_000,
      target: { type: "case", id: "case-7", ref: "CASE-0007", label: "Vladimir Putin" },
    },
    {
      type: "interdiction_hold",
      severity: "critical",
      titleKey: "notifInterdictionHold",
      titleArgs: { ref: "ALRT-0003" },
      detail: "Viktor Bout",
      ts: 1_700_000_400_000,
      target: { type: "alert", id: "alert-3", ref: "ALRT-0003", label: "Viktor Bout" },
    },
    {
      type: "case_overdue",
      severity: "high",
      titleKey: "notifCaseOverdue",
      titleArgs: { ref: "CASE-0009" },
      detail: "Jane Roe",
      ts: 1_700_000_300_000,
      target: { type: "case", id: "case-9", ref: "CASE-0009", label: "Jane Roe" },
    },
  ],
};

describe("NotificationsBell (#303)", () => {
  beforeEach(() => {
    navigate.mockReset();
    listNotifications.mockClear();
    feed.value = { count: 0, items: [] };
    localStorage.clear();
    // drain any pending jump from a previous test
    takeJump("cases");
    takeJump("alerts");
  });

  it("shows the count dot and renders the feed items when opened", async () => {
    feed.value = ITEMS;
    const user = userEvent.setup();
    render(<NotificationsBell />);

    // Dot appears once the feed loads (unseen items).
    expect(await screen.findByTestId("alert-notification-dot")).toBeInTheDocument();

    await user.click(screen.getByTestId("notifications-bell"));
    const pop = await screen.findByTestId("notifications-popover");

    // Every item is rendered with its localized title + count.
    const rows = within(pop).getAllByTestId("notification-item");
    expect(rows).toHaveLength(3);
    expect(within(pop).getByText("SAR for CASE-0007 is overdue")).toBeInTheDocument();
    expect(within(pop).getByText("Hold ALRT-0003 awaits release")).toBeInTheDocument();
    expect(within(pop).getByText("Case CASE-0009 is overdue")).toBeInTheDocument();
    // Count badge in the head.
    expect(within(pop).getByText("3")).toBeInTheDocument();
  });

  it("deep-links a case notification via lib/jump + navigate", async () => {
    feed.value = ITEMS;
    const user = userEvent.setup();
    render(<NotificationsBell />);

    await user.click(await screen.findByTestId("notifications-bell"));
    const pop = await screen.findByTestId("notifications-popover");

    await user.click(within(pop).getByText("SAR for CASE-0007 is overdue"));

    expect(navigate).toHaveBeenCalledWith("cases");
    expect(takeJump("cases")).toBe("case-7");
    // Popover closed after selecting.
    expect(screen.queryByTestId("notifications-popover")).not.toBeInTheDocument();
  });

  it("deep-links an alert notification to the alerts page", async () => {
    feed.value = ITEMS;
    const user = userEvent.setup();
    render(<NotificationsBell />);

    await user.click(await screen.findByTestId("notifications-bell"));
    const pop = await screen.findByTestId("notifications-popover");

    await user.click(within(pop).getByText("Hold ALRT-0003 awaits release"));

    expect(navigate).toHaveBeenCalledWith("alerts");
    expect(takeJump("alerts")).toBe("alert-3");
  });

  it("keeps a 'view all alerts' footer affordance", async () => {
    feed.value = ITEMS;
    const user = userEvent.setup();
    render(<NotificationsBell />);

    await user.click(await screen.findByTestId("notifications-bell"));
    await user.click(screen.getByRole("button", { name: "View all alerts" }));

    expect(navigate).toHaveBeenCalledWith("alerts");
  });

  it("clears the dot after opening, even for a future-deadline item", async () => {
    // Regression (#303 P2): the dot is driven by *seen item keys*, not a wall-
    // clock compare against the item `ts`. A due-soon/overdue item carries a
    // FUTURE deadline as its `ts`; the old `ts > seenTs` test left it perpetually
    // unread after opening. Opening the popover must clear the dot for it too.
    const future = Date.now() + 24 * 3600 * 1000; // a deadline a day out
    feed.value = {
      count: 1,
      items: [
        {
          type: "case_due_soon",
          severity: "medium",
          titleKey: "notifCaseDueSoon",
          titleArgs: { ref: "CASE-0042" },
          detail: "Future Subject",
          ts: future,
          target: { type: "case", id: "case-42", ref: "CASE-0042", label: "Future Subject" },
        },
      ],
    };
    const user = userEvent.setup();
    render(<NotificationsBell />);

    // Dot shows on first load (unseen item).
    expect(await screen.findByTestId("alert-notification-dot")).toBeInTheDocument();

    // Open then close the popover — the loaded item is now marked seen.
    await user.click(screen.getByTestId("notifications-bell"));
    await screen.findByTestId("notifications-popover");
    await user.click(screen.getByTestId("notifications-bell")); // close

    // The dot is gone, despite the deadline still being in the future.
    expect(screen.queryByTestId("alert-notification-dot")).not.toBeInTheDocument();
  });

  it("renders an empty state and no dot when the feed is empty", async () => {
    feed.value = { count: 0, items: [] };
    const user = userEvent.setup();
    render(<NotificationsBell />);

    // Wait for the mount load to settle, then assert no dot.
    await screen.findByTestId("notifications-bell");
    expect(screen.queryByTestId("alert-notification-dot")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("notifications-bell"));
    const pop = await screen.findByTestId("notifications-popover");
    expect(within(pop).getByText("Nothing needs your attention right now.")).toBeInTheDocument();
    expect(within(pop).queryAllByTestId("notification-item")).toHaveLength(0);
  });
});
