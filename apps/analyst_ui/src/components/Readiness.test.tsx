import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl } from "@testing-library/react";

import "../i18n";
import { ReadinessBadge, ReadinessChecklist } from "./Readiness";
import type { ReadinessItem, ReadinessSummary } from "../lib/readiness";

const summary = (state: ReadinessSummary["state"]): ReadinessSummary => ({
  state,
  items: [],
  blockers: [],
});

describe("ReadinessBadge", () => {
  it("renders the localised verdict with a state-toned pill", () => {
    const { container } = render(<ReadinessBadge summary={summary("ready")} />);
    expect(rtl.getByText("Ready")).toBeInTheDocument();
    expect(container.querySelector(".pill.green")).not.toBeNull();
  });

  it("tones the pill red when blocked and amber when reviewing", () => {
    const { container: blocked } = render(<ReadinessBadge summary={summary("blocked")} />);
    expect(blocked.querySelector(".pill.red")).not.toBeNull();
    expect(rtl.getByText("Blocked")).toBeInTheDocument();

    const { container: review } = render(<ReadinessBadge summary={summary("review")} />);
    expect(review.querySelector(".pill.amber")).not.toBeNull();
  });
});

describe("ReadinessChecklist", () => {
  const items: ReadinessItem[] = [
    { key: "passport", label: "readinessDocPassport", state: "ok" },
    { key: "id", label: "readinessDocId", state: "missing" },
    { key: "screening", label: "readinessScreeningStale", state: "warn" },
    { key: "hidden", label: "n/a", state: "na" },
  ];

  it("renders a row per non-na item with the resolved labels", () => {
    const { container } = render(<ReadinessChecklist items={items} />);
    expect(container.querySelectorAll(".readiness-row").length).toBe(3); // na hidden
    expect(rtl.getByText("Passport")).toBeInTheDocument();
    expect(rtl.getByText("ID document")).toBeInTheDocument();
    expect(rtl.getByText("Screening out of date")).toBeInTheDocument();
    expect(rtl.queryByText("n/a")).toBeNull();
  });

  it("tags missing rows and shows the default checklist title", () => {
    render(<ReadinessChecklist items={items} />);
    expect(rtl.getByText("Readiness")).toBeInTheDocument();
    // The "Missing" tag appears for the absent ID document.
    expect(rtl.getByText("Missing")).toBeInTheDocument();
  });

  it("renders nothing when every item is na", () => {
    const { container } = render(
      <ReadinessChecklist items={[{ key: "x", label: "x", state: "na" }]} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("makes rows actionable buttons when onActivate is provided", () => {
    const onActivate = vi.fn();
    render(<ReadinessChecklist items={items} onActivate={onActivate} />);
    const buttons = rtl.getAllByRole("button");
    expect(buttons.length).toBe(3);
    fireEvent.click(buttons[1]); // the missing ID row
    expect(onActivate).toHaveBeenCalledWith(items[1]);
  });
});
