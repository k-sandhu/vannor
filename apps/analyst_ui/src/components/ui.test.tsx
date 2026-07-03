import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import "../i18n";
import {
  AgeBadge,
  BulkReport,
  Drawer,
  EmptyState,
  FreshnessStamp,
  GroupHeader,
  KpiCard,
  Modal,
  PermissionNote,
  PillList,
  RowCheckbox,
  Segmented,
  SelectAllHeader,
  SelectionBar,
  SortableTh,
  TableScroll,
  Tooltip,
  TopicPills,
} from "./ui";
import type { BulkOutcome } from "../lib/selection";

describe("Tooltip", () => {
  it("renders the hint as role=tooltip and wires it to the child via aria-describedby", () => {
    render(
      <Tooltip label="Close this panel">
        <button type="button" aria-label="Close">
          ✕
        </button>
      </Tooltip>,
    );
    const btn = rtl.getByRole("button", { name: "Close" });
    const tip = rtl.getByRole("tooltip");
    expect(tip).toHaveTextContent("Close this panel");
    // The hint is announced to screen readers as the button's description, and
    // the visible name stays the aria-label (description != name).
    expect(btn.getAttribute("aria-describedby")).toBe(tip.id);
    expect(btn).toHaveAccessibleName("Close");
  });

  it("still describes a DISABLED control — the wrapper owns the hint, so 'why greyed out' shows", () => {
    render(
      <Tooltip label="Apply a filter first to save it">
        <button type="button" disabled>
          Save view
        </button>
      </Tooltip>,
    );
    const btn = rtl.getByRole("button", { name: "Save view" });
    expect(btn).toBeDisabled();
    expect(btn.getAttribute("aria-describedby")).toBe(rtl.getByRole("tooltip").id);
  });
});

describe("Modal", () => {
  it("renders a centred dialog (a rung above drawers) and closes on backdrop + Escape when dismissable", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Modal title="Heads up" onClose={onClose} footer={<button type="button">OK</button>}>
        <p>body</p>
      </Modal>,
    );
    const dialog = rtl.getByRole("dialog", { name: "Heads up" });
    expect(dialog).toHaveClass("modal-root");
    fireEvent.click(container.querySelector(".drawer-ov") as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("cannot be dismissed while dismissable=false (no backdrop / Escape close — e.g. a bulk run)", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Modal title="Running" onClose={onClose} dismissable={false}>
        <p>working</p>
      </Modal>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(container.querySelector(".drawer-ov") as HTMLElement);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("returns focus to the opener on close (shared with the Drawer's focus management)", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open modal
          </button>
          {open && (
            <Modal title="Confirm" onClose={() => setOpen(false)} footer={<button type="button">Done</button>}>
              <p>sure?</p>
            </Modal>
          )}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    const opener = rtl.getByRole("button", { name: "Open modal" });
    opener.focus();
    await user.click(opener);
    expect(document.activeElement).not.toBe(opener);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("scopes Escape to the topmost overlay: a modal over a drawer closes only the modal", async () => {
    // PR #311 review (P2): a single Escape must close the raised modal and leave
    // the drawer beneath it (and its in-progress state) intact.
    const drawerClose = vi.fn();
    const modalClose = vi.fn();
    function Harness() {
      const [confirmOpen, setConfirmOpen] = useState(false);
      return (
        <Drawer title="Panel" modal={false} onClose={drawerClose}>
          <button type="button" onClick={() => setConfirmOpen(true)}>
            raise confirm
          </button>
          {confirmOpen && (
            <Modal title="Confirm" onClose={modalClose} footer={<button type="button">OK</button>}>
              <p>over the drawer</p>
            </Modal>
          )}
        </Drawer>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    // The drawer mounts first; raise the modal over it (so it's topmost).
    await user.click(rtl.getByRole("button", { name: "raise confirm" }));
    expect(rtl.getByRole("dialog", { name: "Confirm" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(modalClose).toHaveBeenCalledTimes(1);
    expect(drawerClose).not.toHaveBeenCalled();
  });
});

describe("Segmented", () => {
  const options = [
    { value: "Person", label: "Person" },
    { value: "Company", label: "Company" },
    { value: "Organization", label: "Organization" },
  ];

  it("renders one button per option and marks the selection", () => {
    render(<Segmented value="Company" onChange={() => {}} options={options} ariaLabel="Entity type" />);
    const group = rtl.getByRole("group", { name: "Entity type" });
    expect(group).toBeInTheDocument();
    expect(rtl.getAllByRole("button")).toHaveLength(3);
    expect(rtl.getByRole("button", { name: "Company" })).toHaveAttribute("aria-pressed", "true");
    expect(rtl.getByRole("button", { name: "Person" })).toHaveAttribute("aria-pressed", "false");
  });

  it("fires onChange with the clicked value", () => {
    const onChange = vi.fn();
    render(<Segmented value="Person" onChange={onChange} options={options} />);
    fireEvent.click(rtl.getByRole("button", { name: "Organization" }));
    expect(onChange).toHaveBeenCalledWith("Organization");
  });
});

describe("KpiCard", () => {
  it("is a plain tile without onClick", () => {
    render(<KpiCard label="Screens run" value={4} />);
    expect(rtl.queryByRole("button")).toBeNull();
    expect(rtl.getByText("Screens run")).toBeInTheDocument();
  });

  it("becomes a clickable button with onClick", () => {
    const onClick = vi.fn();
    render(<KpiCard label="Open cases" value={2} onClick={onClick} />);
    fireEvent.click(rtl.getByRole("button", { name: /Open cases/ }));
    expect(onClick).toHaveBeenCalled();
  });
});

describe("SortableTh", () => {
  function renderTh(sort: { key: "score"; dir: "asc" | "desc" } | null, onSort = vi.fn()) {
    render(
      <table>
        <thead>
          <tr>
            <SortableTh label="Score" sortKey="score" sort={sort} onSort={onSort} />
          </tr>
        </thead>
      </table>,
    );
    return onSort;
  }

  it("exposes the active direction via aria-sort and fires onSort", () => {
    const onSort = renderTh({ key: "score", dir: "desc" });
    expect(rtl.getByRole("columnheader")).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(rtl.getByRole("button", { name: /Score/ }));
    expect(onSort).toHaveBeenCalledWith("score");
  });

  it("has no aria-sort when inactive", () => {
    renderTh(null);
    expect(rtl.getByRole("columnheader")).not.toHaveAttribute("aria-sort");
  });

  it("announces the active sort column + direction via a polite live region (issue #110)", () => {
    const { rerender } = render(
      <table>
        <thead>
          <tr>
            <SortableTh label="Score" sortKey="score" sort={null} onSort={vi.fn()} />
          </tr>
        </thead>
      </table>,
    );
    // Inactive: the live region exists but is empty (nothing to announce).
    const liveEl = rtl.getByRole("columnheader").querySelector('[aria-live="polite"]');
    expect(liveEl).not.toBeNull();
    expect(liveEl).toHaveTextContent("");

    // Becoming the active descending column announces the new state.
    rerender(
      <table>
        <thead>
          <tr>
            <SortableTh label="Score" sortKey="score" sort={{ key: "score", dir: "desc" }} onSort={vi.fn()} />
          </tr>
        </thead>
      </table>,
    );
    expect(rtl.getByRole("columnheader").querySelector('[aria-live="polite"]')).toHaveTextContent(
      /Score.*descending/i,
    );
  });

  it("uses sortLabel for the announcement when the label is not plain text", () => {
    render(
      <table>
        <thead>
          <tr>
            <SortableTh
              label={<span>Risk</span>}
              sortKey="score"
              sort={{ key: "score", dir: "asc" }}
              onSort={vi.fn()}
              sortLabel="Risk score"
            />
          </tr>
        </thead>
      </table>,
    );
    expect(rtl.getByRole("columnheader").querySelector('[aria-live="polite"]')).toHaveTextContent(
      /Risk score.*ascending/i,
    );
  });
});

describe("TableScroll", () => {
  it("wraps a table in the bounded scroll container used for sticky headers", () => {
    const { container } = render(
      <TableScroll data-testid="orders-table">
        <table className="tbl">
          <thead>
            <tr>
              <th>Ref</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>TX-1</td>
            </tr>
          </tbody>
        </table>
      </TableScroll>,
    );

    const wrap = rtl.getByTestId("orders-table");
    expect(wrap).toHaveClass("tbl-wrap");
    expect(container.querySelector(".tbl")?.closest(".tbl-wrap")).toBe(wrap);
  });
});

describe("AgeBadge", () => {
  const HOUR = 3_600_000;
  const NOW = 1700000000000;

  it("shows the relative age with the absolute time on hover", () => {
    render(<AgeBadge ts={NOW - 2 * HOUR} now={NOW} />);
    const el = rtl.getByText("2h ago");
    expect(el).toHaveAttribute("title");
    expect(el.className).not.toMatch(/warn|late/);
  });

  it("flags active items as warn past 24h and late past 72h", () => {
    render(<AgeBadge ts={NOW - 30 * HOUR} active now={NOW} />);
    expect(rtl.getByText("1d ago").className).toMatch(/warn/);
    render(<AgeBadge ts={NOW - 100 * HOUR} active now={NOW} />);
    expect(rtl.getByText("4d ago").className).toMatch(/late/);
  });

  it("keeps inactive items neutral no matter the age", () => {
    render(<AgeBadge ts={NOW - 100 * HOUR} now={NOW} />);
    expect(rtl.getByText("4d ago").className).not.toMatch(/warn|late/);
  });
});

describe("GroupHeader", () => {
  const HOUR = 3_600_000;
  const NOW = 1_700_000_000_000;

  it("surfaces urgency aggregates and toggles from the keyboard", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(
      <GroupHeader
        label="Customer · Atlas Exchange"
        aggregate={{
          count: 2,
          totalAmount: 16_500,
          currency: "USD",
          worstSeverity: "critical",
          openCount: 1,
          flaggedCount: 1,
          overdueCount: 1,
          newestTimestamp: NOW - HOUR,
          oldestActiveTimestamp: NOW - 80 * HOUR,
          critical: true,
        }}
        expanded
        onToggle={onToggle}
        now={NOW}
        openText="1 open alert"
        flaggedText="1 flagged"
      />,
    );

    const button = rtl.getByRole("button", { name: /Customer · Atlas Exchange/ });
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button.className).toMatch(/critical/);
    expect(rtl.getByText("2 rows")).toBeInTheDocument();
    expect(rtl.getByText("Critical")).toBeInTheDocument();
    expect(rtl.getByText("16,500 USD")).toBeInTheDocument();
    expect(rtl.getByText("1 open alert")).toBeInTheDocument();
    expect(rtl.getByText("1 flagged")).toBeInTheDocument();
    expect(rtl.getByText("1 overdue")).toBeInTheDocument();
    button.focus();
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalled();
  });
});

describe("EmptyState", () => {
  it("renders an optional action so empty screens aren't dead ends", () => {
    const onClick = vi.fn();
    render(
      <EmptyState
        message="Nothing yet"
        action={
          <button type="button" onClick={onClick}>
            Run a screening
          </button>
        }
      />,
    );
    fireEvent.click(rtl.getByRole("button", { name: "Run a screening" }));
    expect(onClick).toHaveBeenCalled();
  });
});

describe("FreshnessStamp", () => {
  const HOUR = 3_600_000;
  const NOW = 1_700_000_000_000;

  it("shows when the data was last updated and triggers a refresh", () => {
    const onRefresh = vi.fn();
    render(<FreshnessStamp ts={NOW - 2 * HOUR} now={NOW} onRefresh={onRefresh} />);
    // Relative freshness, with the absolute time available on hover.
    const stamp = rtl.getByText(/Updated 2h ago/);
    expect(stamp).toBeInTheDocument();
    expect(stamp).toHaveAttribute("title"); // absolute timestamp on hover
    fireEvent.click(rtl.getByRole("button", { name: "Refresh" }));
    expect(onRefresh).toHaveBeenCalled();
  });

  it("renders just the refresh control before the first load (no timestamp)", () => {
    render(<FreshnessStamp ts={null} onRefresh={() => {}} />);
    expect(rtl.queryByText(/Updated/)).toBeNull();
    expect(rtl.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  });
});

describe("Drawer", () => {
  it("renders a right-side dialog with title and closes via the close button", () => {
    const onClose = vi.fn();
    render(
      <Drawer title="Add entry" onClose={onClose}>
        <p>body</p>
      </Drawer>,
    );
    expect(rtl.getByRole("dialog", { name: "Add entry" })).toBeInTheDocument();
    expect(rtl.getByText("body")).toBeInTheDocument();
    fireEvent.click(rtl.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(
      <Drawer title="Add entry" onClose={onClose}>
        <p>body</p>
      </Drawer>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("gives the icon-only close button a styled tooltip (guards the wrapper against an unwrap)", () => {
    render(
      <Drawer title="Add entry" onClose={vi.fn()}>
        <p>body</p>
      </Drawer>,
    );
    const close = rtl.getByRole("button", { name: "Close" });
    const tip = rtl.getByRole("tooltip");
    expect(tip).toHaveTextContent("Close this panel");
    expect(close.getAttribute("aria-describedby")).toBe(tip.id);
  });

  it("non-modal mode drops the backdrop so the app behind stays usable", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Drawer title="Assistant" onClose={onClose} modal={false}>
        <button type="button">inside</button>
      </Drawer>,
    );
    const dialog = rtl.getByRole("dialog", { name: "Assistant" });
    expect(dialog).toHaveClass("nonmodal");
    expect(dialog).toHaveAttribute("aria-modal", "false");
    // No dimming/click-catching overlay: the rest of the console keeps working.
    expect(container.querySelector(".drawer-ov")).toBeNull();
    // It's still dismissible from the keyboard.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("moves initial focus into the panel on open (issue #110)", () => {
    render(
      <Drawer title="Add entry" onClose={vi.fn()}>
        <button type="button">First field</button>
      </Drawer>,
    );
    // Focus lands on the first focusable inside the panel — here the Close
    // button, which precedes the body content in DOM order — never on the page
    // behind the dialog.
    const dialog = rtl.getByRole("dialog", { name: "Add entry" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(rtl.getByRole("button", { name: "Close" }));
  });

  it("returns focus to the element that opened it on close (issue #110)", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open drawer
          </button>
          {open && (
            <Drawer title="Add entry" onClose={() => setOpen(false)}>
              <p>body</p>
            </Drawer>
          )}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    const opener = rtl.getByRole("button", { name: "Open drawer" });
    opener.focus();
    await user.click(opener);
    // Drawer is open and has taken focus off the opener.
    expect(rtl.getByRole("dialog", { name: "Add entry" })).toBeInTheDocument();
    expect(document.activeElement).not.toBe(opener);
    // Closing returns focus to the opener.
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("returns focus to the opener even for a non-modal companion drawer on close", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open assistant
          </button>
          {open && (
            <Drawer title="Assistant" modal={false} onClose={() => setOpen(false)}>
              <button type="button">inside</button>
            </Drawer>
          )}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    const opener = rtl.getByRole("button", { name: "Open assistant" });
    opener.focus();
    await user.click(opener);
    // Focus moved into the companion panel.
    expect(document.activeElement).not.toBe(opener);
    // Closing a non-modal drawer now restores focus to its opener too (the
    // companion assistant previously stranded focus on <body>).
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("traps Tab within the panel while open (issue #110)", async () => {
    const user = userEvent.setup();
    render(
      <Drawer title="Add entry" onClose={vi.fn()}>
        <button type="button">Field A</button>
        <button type="button">Field B</button>
      </Drawer>,
    );
    const close = rtl.getByRole("button", { name: "Close" });
    const a = rtl.getByRole("button", { name: "Field A" });
    const b = rtl.getByRole("button", { name: "Field B" });
    // Initial focus is on the close button (first focusable in DOM order).
    expect(document.activeElement).toBe(close);
    // Shift+Tab from the first focusable wraps to the last focusable in the panel.
    await user.tab({ shift: true });
    expect([close, a, b]).toContain(document.activeElement);
    expect(document.activeElement).toBe(b);
    // Tab from the last wraps back to the first.
    await user.tab();
    expect(document.activeElement).toBe(close);
  });
});

describe("SelectionBar (issue #102)", () => {
  it("renders nothing when no rows are selected", () => {
    const { container } = render(
      <SelectionBar count={0} onClear={() => {}}>
        <button>Dismiss</button>
      </SelectionBar>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the count + actions and fires clear", () => {
    const onClear = vi.fn();
    render(
      <SelectionBar count={3} onClear={onClear}>
        <button>Dismiss</button>
      </SelectionBar>,
    );
    expect(rtl.getByText("3 selected")).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    fireEvent.click(rtl.getByRole("button", { name: "Clear selection" }));
    expect(onClear).toHaveBeenCalled();
  });
});

describe("SelectAllHeader tri-state (issue #102)", () => {
  function checkbox() {
    return rtl.getByRole("checkbox", { name: "Select all rows" }) as HTMLInputElement;
  }

  it("is unchecked at 'none'", () => {
    render(
      <table>
        <thead>
          <tr>
            <SelectAllHeader state="none" onToggle={() => {}} label="Select all rows" />
          </tr>
        </thead>
      </table>,
    );
    expect(checkbox().checked).toBe(false);
    expect(checkbox().indeterminate).toBe(false);
  });

  it("is indeterminate at 'some' and checked at 'all'", () => {
    const { rerender } = render(
      <table>
        <thead>
          <tr>
            <SelectAllHeader state="some" onToggle={() => {}} label="Select all rows" />
          </tr>
        </thead>
      </table>,
    );
    expect(checkbox().indeterminate).toBe(true);
    expect(checkbox().checked).toBe(false);
    rerender(
      <table>
        <thead>
          <tr>
            <SelectAllHeader state="all" onToggle={() => {}} label="Select all rows" />
          </tr>
        </thead>
      </table>,
    );
    expect(checkbox().checked).toBe(true);
    expect(checkbox().indeterminate).toBe(false);
  });
});

describe("RowCheckbox (issue #102)", () => {
  it("reports a Shift-modified click for range select and stops row propagation", () => {
    const onToggle = vi.fn();
    const onRowClick = vi.fn();
    render(
      <table>
        <tbody>
          <tr onClick={onRowClick}>
            <RowCheckbox checked={false} onToggle={onToggle} label="Select ALR-1" />
          </tr>
        </tbody>
      </table>,
    );
    const box = rtl.getByRole("checkbox", { name: "Select ALR-1" });
    fireEvent.click(box, { shiftKey: true });
    expect(onToggle).toHaveBeenCalledWith(true);
    // The checkbox click must not bubble to open the row detail.
    expect(onRowClick).not.toHaveBeenCalled();
  });
});

describe("PermissionNote (issue #102/#109)", () => {
  it("defaults to the shared 'Requires manager' label", () => {
    render(<PermissionNote />);
    expect(rtl.getByText("Requires manager")).toBeInTheDocument();
  });
});

describe("BulkReport partial-failure report (issue #102)", () => {
  const outcomes: BulkOutcome[] = [
    { id: "1", label: "ALR-1", ok: true },
    { id: "2", label: "ALR-2", ok: false, error: "Gateway 403: forbidden" },
    { id: "3", label: "ALR-3", ok: true },
  ];

  it("shows a live progress line while running", () => {
    render(
      <BulkReport
        title="Dismissing 3 alerts"
        progress={{ done: 1, total: 3, outcomes: [outcomes[0]], running: true }}
        outcomes={null}
        onClose={() => {}}
      />,
    );
    expect(rtl.getByText(/Working… 1 of 3/)).toBeInTheDocument();
    // Close is disabled until the batch finishes.
    expect(rtl.getByRole("button", { name: "Close" })).toBeDisabled();
  });

  it("summarises ok/failed and lists each failed row with its error", () => {
    const onClose = vi.fn();
    render(<BulkReport title="Dismissing 3 alerts" progress={null} outcomes={outcomes} onClose={onClose} />);
    expect(rtl.getByText("2 succeeded")).toBeInTheDocument();
    expect(rtl.getByText("1 failed")).toBeInTheDocument();
    // The failed row surfaces its id label and the gateway error, not a silent drop.
    expect(rtl.getByText("ALR-2")).toBeInTheDocument();
    expect(rtl.getByText(/Gateway 403/)).toBeInTheDocument();
    const close = rtl.getByRole("button", { name: "Close" });
    expect(close).not.toBeDisabled();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("PillList", () => {
  const items = ["A1", "B2", "C3", "D4", "E5"];

  it("caps the row and hides the overflow behind a '+N more' control", () => {
    render(<PillList items={items} max={3} />);
    // First three render…
    expect(rtl.getByText("A1")).toBeInTheDocument();
    expect(rtl.getByText("C3")).toBeInTheDocument();
    // …the rest stay hidden until expanded.
    expect(rtl.queryByText("D4")).not.toBeInTheDocument();
    expect(rtl.queryByText("E5")).not.toBeInTheDocument();
  });

  it("renders the overflow tail as a collapsed toggle button, not dead text", () => {
    render(<PillList items={items} max={3} />);
    const toggle = rtl.getByRole("button", { name: "+2 more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("reveals the hidden pills when the '+N more' toggle is clicked", () => {
    render(<PillList items={items} max={3} />);
    fireEvent.click(rtl.getByRole("button", { name: "+2 more" }));
    expect(rtl.getByText("D4")).toBeInTheDocument();
    expect(rtl.getByText("E5")).toBeInTheDocument();
    // The toggle stays present, now expanded and offering to collapse.
    const collapse = rtl.getByRole("button", { name: "Show less" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
  });

  it("collapses back to the capped set when toggled again", () => {
    render(<PillList items={items} max={3} />);
    fireEvent.click(rtl.getByRole("button", { name: "+2 more" }));
    fireEvent.click(rtl.getByRole("button", { name: "Show less" }));
    expect(rtl.queryByText("D4")).not.toBeInTheDocument();
    expect(rtl.getByRole("button", { name: "+2 more" })).toHaveAttribute("aria-expanded", "false");
  });

  it("renders no toggle when nothing overflows", () => {
    render(<PillList items={["only", "two"]} max={3} />);
    expect(rtl.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("TopicPills", () => {
  // Unknown codes humanize predictably (capitalized) and all sort gray, so the
  // displayed order matches the input order.
  const topics = ["alpha", "bravo", "charlie", "delta"];

  it("caps the chips and keeps the overflow hidden by default", () => {
    render(<TopicPills topics={topics} max={2} />);
    expect(rtl.getByText("Alpha")).toBeInTheDocument();
    expect(rtl.getByText("Bravo")).toBeInTheDocument();
    expect(rtl.queryByText("Charlie")).not.toBeInTheDocument();
  });

  it("expands and collapses the hidden topics via the '+N more' toggle", () => {
    render(<TopicPills topics={topics} max={2} />);
    const toggle = rtl.getByRole("button", { name: "+2 more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(toggle);
    expect(rtl.getByText("Charlie")).toBeInTheDocument();
    expect(rtl.getByText("Delta")).toBeInTheDocument();

    fireEvent.click(rtl.getByRole("button", { name: "Show less" }));
    expect(rtl.queryByText("Charlie")).not.toBeInTheDocument();
  });
});
