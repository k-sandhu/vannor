import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { Bars, Donut } from "./Charts";

describe("Donut accessibility (issue #110)", () => {
  const segments = [
    { value: 4, color: "var(--red)", label: "High" },
    { value: 2, color: "var(--amber)", label: "Medium" },
    { value: 1, color: "var(--green)", label: "Low" },
  ];

  it("exposes the figure as a single role=img carrying the breakdown and total", () => {
    render(<Donut segments={segments} ariaLabel="Risk distribution" />);
    const img = screen.getByRole("img", { name: /Risk distribution/ });
    const label = img.getAttribute("aria-label") ?? "";
    // The label names the chart, lists each segment with its value, and the total.
    expect(label).toMatch(/High 4/);
    expect(label).toMatch(/Medium 2/);
    expect(label).toMatch(/Low 1/);
    expect(label).toMatch(/total 7/);
  });

  it("still gets a role=img label without an explicit ariaLabel", () => {
    render(<Donut segments={segments} />);
    const img = screen.getByRole("img");
    expect(img.getAttribute("aria-label") ?? "").toMatch(/total 7/);
  });
});

describe("Bars accessibility (issue #110)", () => {
  const data = [
    { label: "Mon", value: 3 },
    { label: "Tue", value: 5 },
    { label: "Wed", value: 1 },
  ];

  it("exposes a decorative bar chart as one role=img with values + total", () => {
    render(<Bars data={data} ariaLabel="Screening activity" />);
    const img = screen.getByRole("img", { name: /Screening activity/ });
    const label = img.getAttribute("aria-label") ?? "";
    expect(label).toMatch(/Mon 3/);
    expect(label).toMatch(/Tue 5/);
    expect(label).toMatch(/total 9/);
    // A non-interactive chart must not register clickable controls.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("becomes a labelled group (not an img) when bars are interactive, keeping bar buttons operable", () => {
    const onClick = vi.fn();
    render(
      <Bars
        ariaLabel="Screening activity"
        data={[
          { label: "Mon", value: 3, onClick },
          { label: "Tue", value: 5, onClick },
        ]}
      />,
    );
    // Interactive charts use role=group so the inner buttons stay in the a11y tree.
    expect(screen.queryByRole("img")).toBeNull();
    const group = screen.getByRole("group", { name: /Screening activity/ });
    expect(group.getAttribute("aria-label") ?? "").toMatch(/total 8/);
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });
});
