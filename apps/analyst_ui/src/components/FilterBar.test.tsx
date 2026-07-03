import { describe, expect, it, vi } from "vitest";
import { render, screen as rtl } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import "../i18n";
import { FilterBar } from "./FilterBar";

describe("FilterBar (active-filter chips)", () => {
  it("renders nothing when there are no active filters", () => {
    const { container } = render(<FilterBar filters={[]} onClearAll={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders one chip per active filter and a Clear-all reset", () => {
    render(
      <FilterBar
        filters={[
          { key: "status", label: "Status: Open", onClear: () => {} },
          { key: "risk", label: "Risk: High", onClear: () => {} },
        ]}
        onClearAll={() => {}}
      />,
    );
    expect(rtl.getByText("Status: Open")).toBeInTheDocument();
    expect(rtl.getByText("Risk: High")).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: "Clear all" })).toBeInTheDocument();
  });

  it("clears just one filter via its ✕ without touching the others", async () => {
    const user = userEvent.setup();
    const clearStatus = vi.fn();
    const clearRisk = vi.fn();
    const clearAll = vi.fn();
    render(
      <FilterBar
        filters={[
          { key: "status", label: "Status: Open", onClear: clearStatus },
          { key: "risk", label: "Risk: High", onClear: clearRisk },
        ]}
        onClearAll={clearAll}
      />,
    );
    // Each chip exposes a labelled clear control.
    await user.click(rtl.getByRole("button", { name: "Clear Status: Open filter" }));
    expect(clearStatus).toHaveBeenCalledTimes(1);
    expect(clearRisk).not.toHaveBeenCalled();
    expect(clearAll).not.toHaveBeenCalled();
  });

  it("wires each chip's ✕ to a styled tooltip describing what it clears", () => {
    render(
      <FilterBar
        filters={[{ key: "status", label: "Status: Open", onClear: () => {} }]}
        onClearAll={() => {}}
      />,
    );
    const clear = rtl.getByRole("button", { name: "Clear Status: Open filter" });
    const tip = rtl.getByRole("tooltip");
    expect(tip).toHaveTextContent("Clear Status: Open filter");
    expect(clear.getAttribute("aria-describedby")).toBe(tip.id);
  });

  it("fires onClearAll from the reset button", async () => {
    const user = userEvent.setup();
    const clearAll = vi.fn();
    render(
      <FilterBar
        filters={[{ key: "status", label: "Status: Open", onClear: () => {} }]}
        onClearAll={clearAll}
      />,
    );
    await user.click(rtl.getByRole("button", { name: "Clear all" }));
    expect(clearAll).toHaveBeenCalledTimes(1);
  });
});
