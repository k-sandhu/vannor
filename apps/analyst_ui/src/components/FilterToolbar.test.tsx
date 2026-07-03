import { render, screen as rtl } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import "../i18n";
import { FilterToolbar } from "./FilterToolbar";

describe("FilterToolbar", () => {
  it("renders filter and view-control clusters", () => {
    render(
      <FilterToolbar
        filters={<button type="button">Customer filter</button>}
        viewControls={<button type="button">Saved views</button>}
      />,
    );

    expect(rtl.getByRole("toolbar", { name: "Filters" })).toBeInTheDocument();
    expect(rtl.getByText("Customer filter").closest(".filters-left")).toBeInTheDocument();
    expect(rtl.getByText("Saved views").closest(".filters-right")).toBeInTheDocument();
  });

  it("toggles optional secondary filters", async () => {
    const user = userEvent.setup();
    render(
      <FilterToolbar
        filters={<button type="button">Customer filter</button>}
        viewControls={<button type="button">Saved views</button>}
        moreFilters={<input aria-label="Minimum amount" />}
      />,
    );

    expect(rtl.queryByLabelText("Minimum amount")).not.toBeInTheDocument();
    await user.click(rtl.getByRole("button", { name: "More filters" }));
    expect(rtl.getByLabelText("Minimum amount")).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: "More filters" })).toHaveAttribute("aria-expanded", "true");

    await user.click(rtl.getByRole("button", { name: "More filters" }));
    expect(rtl.queryByLabelText("Minimum amount")).not.toBeInTheDocument();
  });
});
