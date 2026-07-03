import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl } from "@testing-library/react";

import "../i18n";
import { saveView } from "../lib/views";
import { SavedViews } from "./SavedViews";

function renderMenu(
  props: Partial<React.ComponentProps<typeof SavedViews>> = {},
) {
  const onApply = vi.fn();
  render(
    <SavedViews
      page="alerts"
      current={{ severity: "high" }}
      canSave
      onApply={onApply}
      {...props}
    />,
  );
  return { onApply };
}

describe("SavedViews", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("opens to an empty state when no views are saved", () => {
    renderMenu();
    fireEvent.click(rtl.getByRole("button", { name: /Saved views/ }));
    expect(rtl.getByText("No saved views yet.")).toBeInTheDocument();
  });

  it("saves the current filterset under a prompted name and persists it", () => {
    const promptSpy = vi.spyOn(window, "prompt").mockReturnValue("High sev");
    const onSaved = vi.fn();
    renderMenu({ onSaved });
    fireEvent.click(rtl.getByRole("button", { name: /Saved views/ }));
    fireEvent.click(rtl.getByRole("button", { name: /Save current view/ }));

    expect(onSaved).toHaveBeenCalledWith("High sev");
    expect(JSON.parse(localStorage.getItem("aml.analyst.views.v1")!).alerts[0]).toEqual({
      name: "High sev",
      params: { severity: "high" },
    });
    promptSpy.mockRestore();
  });

  it("disables saving when there is nothing to save and explains why via a tooltip", () => {
    renderMenu({ canSave: false });
    fireEvent.click(rtl.getByRole("button", { name: /Saved views/ }));
    const save = rtl.getByRole("button", { name: /Save current view/ });
    expect(save).toBeDisabled();
    // The disabled-reason rides a styled tooltip — a native title= never renders
    // on a disabled button, so the hint is wired as an aria-describedby. This
    // guards the flagship disabled-reason wiring against an accidental unwrap.
    const tip = rtl.getByText("Apply a filter first to save it as a view.");
    expect(tip).toHaveAttribute("role", "tooltip");
    expect(save.getAttribute("aria-describedby")).toBe(tip.id);
  });

  it("lists a saved view, applies its params, and deletes it", () => {
    saveView("alerts", "Critical only", { severity: "critical", status: "open" });
    const { onApply } = renderMenu();
    // The trigger shows the saved-view count.
    fireEvent.click(rtl.getByRole("button", { name: /Saved views \(1\)/ }));
    // Apply hands the stored params back to the page.
    fireEvent.click(rtl.getByRole("button", { name: "Critical only" }));
    expect(onApply).toHaveBeenCalledWith({ severity: "critical", status: "open" });

    // Re-open and delete it.
    fireEvent.click(rtl.getByRole("button", { name: /Saved views/ }));
    fireEvent.click(rtl.getByRole("button", { name: /Delete view Critical only/ }));
    expect(JSON.parse(localStorage.getItem("aml.analyst.views.v1")!).alerts).toEqual([]);
  });
});
