import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl } from "@testing-library/react";

import "../i18n";
import { DataState } from "./DataState";

describe("DataState", () => {
  it("shows skeleton placeholder rows while loading with no data yet", () => {
    const { container } = render(
      <DataState loading error={null} empty>
        <div>loaded</div>
      </DataState>,
    );
    // No content children, no jarring centred spinner.
    expect(rtl.queryByText("loaded")).toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
    // Skeleton rows hint the incoming shape and reserve vertical space.
    const rows = container.querySelectorAll(".skel-row");
    expect(rows.length).toBeGreaterThan(0);
    // The placeholder is labelled for assistive tech.
    expect(rtl.getByRole("status")).toHaveAttribute("aria-busy", "true");
  });

  it("honours the skeletonRows count", () => {
    const { container } = render(
      <DataState loading error={null} empty skeletonRows={3}>
        <div>loaded</div>
      </DataState>,
    );
    expect(container.querySelectorAll(".skel-row").length).toBe(3);
  });

  it("renders children once loaded (not the skeleton)", () => {
    const { container } = render(
      <DataState loading={false} error={null}>
        <div>loaded</div>
      </DataState>,
    );
    expect(rtl.getByText("loaded")).toBeInTheDocument();
    expect(container.querySelector(".skel-row")).toBeNull();
  });

  it("shows the error message and a working retry button", () => {
    const onRetry = vi.fn();
    render(
      <DataState loading={false} error="boom" onRetry={onRetry}>
        <div>loaded</div>
      </DataState>,
    );
    expect(rtl.getByText("Couldn't load data from the gateway.")).toBeInTheDocument();
    expect(rtl.getByText("boom")).toBeInTheDocument();
    fireEvent.click(rtl.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalled();
  });
});
