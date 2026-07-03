import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";

// Mutable role set so each test can act as analyst or manager.
const h = vi.hoisted(() => ({ roles: ["analyst_l1"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => h.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const SEED_ENTRY = {
  id: "demo-bl-001",
  schema: "Person",
  name: "Demo Watchlist Person",
  aliases: ["Ahmed Salih"],
  birthDate: "1975-04-12",
  nationality: "us",
  idNumber: "19750412123",
  passportNumber: null,
  registrationNumber: null,
  address: "12 Market St, Metro City",
  topics: ["sanction"],
  notes: "Listed by regulatory circular 44.",
  status: "active",
  source: "seed",
  createdTs: 1700000000000,
  createdBy: "system",
  updatedTs: 1700000000000,
  updatedBy: "system",
};

const DRY_RUN = {
  batchId: "b1",
  committed: false,
  fileKey: "watchlist-imports/b1/original.csv",
  filename: "e.csv",
  totalRows: 2,
  valid: 1,
  rejected: 1,
  duplicates: 0,
  preview: [
    { row: 1, name: "Imported A", schema: "Person", ok: true, duplicate: false, errors: [] },
    { row: 2, name: null, schema: null, ok: false, duplicate: false, errors: ["name is required"] },
  ],
};

const api = vi.hoisted(() => ({
  listWatchlist: vi.fn(),
  listWatchlistImports: vi.fn(),
  createWatchlistEntry: vi.fn(),
  updateWatchlistEntry: vi.fn(),
  deactivateWatchlistEntry: vi.fn(),
  importWatchlistCsv: vi.fn(),
}));
vi.mock("../api", () => api);

import i18n from "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump, setJump } from "../lib/jump";
import { Watchlist } from "./Watchlist";

function renderWatchlist() {
  return render(
    <ToastProvider>
      <Watchlist />
    </ToastProvider>,
  );
}

describe("Watchlist manager", () => {
  beforeEach(async () => {
    h.roles = ["analyst_l1"];
    // Reset the hash so a sibling test's filter state can't seed this one
    // (the page now seeds filters from the URL hash, #103).
    window.location.hash = "";
    localStorage.clear(); // saved views (#103) persist in localStorage
    await i18n.changeLanguage("en");
    Object.values(api).forEach((fn) => fn.mockReset());
    api.listWatchlist.mockResolvedValue([SEED_ENTRY]);
    api.listWatchlistImports.mockResolvedValue([]);
  });

  it("lists entries for any user", async () => {
    renderWatchlist();
    expect(await rtl.findByText("Demo Watchlist Person")).toBeInTheDocument();
  });

  it("expands a row into the full entity record", async () => {
    renderWatchlist();
    fireEvent.click(await rtl.findByText("Demo Watchlist Person"));
    // Pop-down shows identifiers, notes and audit fields kept off the table.
    expect(await rtl.findByText("19750412123")).toBeInTheDocument();
    expect(rtl.getByText("12 Market St, Metro City")).toBeInTheDocument();
    expect(rtl.getByText("Listed by regulatory circular 44.")).toBeInTheDocument();
    expect(rtl.getByText("Created by")).toBeInTheDocument();
    // Clicking again collapses it.
    fireEvent.click(rtl.getByText("Demo Watchlist Person"));
    expect(rtl.queryByText("19750412123")).not.toBeInTheDocument();
  });

  // Issue #110 — the expandable row is keyboard-operable (focusable, Enter
  // toggles, Space toggles back without scrolling the page).
  it("expands and collapses the row from the keyboard", async () => {
    renderWatchlist();
    const row = (await rtl.findByText("Demo Watchlist Person")).closest("tr")!;
    expect(row).toHaveAttribute("tabindex", "0");

    fireEvent.keyDown(row, { key: "Enter" });
    expect(await rtl.findByText("19750412123")).toBeInTheDocument();
    expect(row).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(row, { key: " " });
    expect(rtl.queryByText("19750412123")).not.toBeInTheDocument();
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  it("offers identifier fields in the entry form (person vs company)", async () => {
    h.roles = ["manager_l2"];
    renderWatchlist();
    fireEvent.click(await rtl.findByRole("button", { name: /Add entry/ }));
    // Person defaults: national id + passport.
    expect(await rtl.findByText(/National ID number/)).toBeInTheDocument();
    expect(rtl.getByText(/Passport number/)).toBeInTheDocument();
    // Switch to Company → registration number replaces them.
    fireEvent.click(rtl.getAllByRole("button", { name: "Company" })[0]);
    expect(rtl.getByText(/Registration number/)).toBeInTheDocument();
    expect(rtl.queryByText(/National ID number/)).not.toBeInTheDocument();
  });

  it("shows disabled mutate controls with a Requires-manager label for a non-manager", async () => {
    renderWatchlist();
    await rtl.findByText("Demo Watchlist Person");
    // A10: a disabled, labelled control instead of a mystery gap.
    const add = rtl.getByRole("button", { name: /Add entry/ });
    const importBtn = rtl.getByRole("button", { name: /Import CSV/ });
    expect(add).toBeDisabled();
    expect(importBtn).toBeDisabled();
    expect(add).toHaveAttribute("title", "Requires manager");
    // Per-row Edit / Deactivate actions are not offered to non-managers.
    expect(rtl.queryByRole("button", { name: /^Edit$/ })).toBeNull();
    expect(rtl.queryByRole("button", { name: /Deactivate/ })).toBeNull();
  });

  it("shows mutate controls for a manager", async () => {
    h.roles = ["manager_l2", "analyst_l1"];
    renderWatchlist();
    expect(await rtl.findByRole("button", { name: /Add entry/ })).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: /Import CSV/ })).toBeInTheDocument();
  });

  it("manager edits an entry and saves the patch", async () => {
    h.roles = ["manager_l2"];
    api.updateWatchlistEntry.mockResolvedValue({ ...SEED_ENTRY, name: "Edited Name" });
    renderWatchlist();

    fireEvent.click(await rtl.findByRole("button", { name: /^Edit$/ }));
    const nameInput = await rtl.findByDisplayValue("Demo Watchlist Person");
    fireEvent.change(nameInput, { target: { value: "Edited Name" } });
    fireEvent.click(rtl.getByRole("button", { name: /^Save$/ }));

    await waitFor(() => expect(api.updateWatchlistEntry).toHaveBeenCalled());
    expect(api.updateWatchlistEntry.mock.calls[0][0]).toBe("demo-bl-001");
    expect(api.updateWatchlistEntry.mock.calls[0][1].name).toBe("Edited Name");
  });

  it("manager deactivates an entry after confirming via the in-app dialog", async () => {
    h.roles = ["manager_l2"];
    api.deactivateWatchlistEntry.mockResolvedValue({ ...SEED_ENTRY, status: "inactive" });
    renderWatchlist();

    // The row button opens the themed confirm dialog — no native window.confirm.
    fireEvent.click(await rtl.findByRole("button", { name: /Deactivate/ }));
    const dialog = await rtl.findByRole("dialog");
    expect(api.deactivateWatchlistEntry).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: /Deactivate/ }));
    await waitFor(() =>
      expect(api.deactivateWatchlistEntry).toHaveBeenCalledWith("demo-bl-001"),
    );
  });

  it("does not deactivate when the confirm dialog is cancelled", async () => {
    h.roles = ["manager_l2"];
    renderWatchlist();

    fireEvent.click(await rtl.findByRole("button", { name: /Deactivate/ }));
    const dialog = await rtl.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(rtl.queryByRole("dialog")).toBeNull());
    expect(api.deactivateWatchlistEntry).not.toHaveBeenCalled();
  });

  it("opens a global-search jump as a prefilled search with the entry expanded", async () => {
    setJump("watchlist", "demo-bl-001");
    renderWatchlist();
    await waitFor(() =>
      expect(api.listWatchlist).toHaveBeenLastCalledWith("all", "demo-bl-001"),
    );
    expect(rtl.getByRole("textbox", { name: "Search" })).toHaveValue("demo-bl-001");
    expect(await rtl.findByText("19750412123")).toBeInTheDocument();
    expect(peekJump("watchlist")).toBeNull(); // one-shot: consumed on mount
  });

  it("filters by status via the segmented buttons", async () => {
    renderWatchlist();
    await rtl.findByText("Demo Watchlist Person");
    // Status tabs now carry per-status counts (#103); match the tab by prefix.
    fireEvent.click(rtl.getByRole("button", { name: /^Inactive/ }));
    await waitFor(() =>
      expect(api.listWatchlist).toHaveBeenLastCalledWith("inactive", ""),
    );
  });

  it("opens the entry form as a dialog and closes it on Escape", async () => {
    h.roles = ["manager_l2"];
    renderWatchlist();
    fireEvent.click(await rtl.findByRole("button", { name: /Add entry/ }));
    expect(rtl.getByRole("dialog", { name: "Add entry" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(rtl.queryByRole("dialog")).toBeNull());
  });

  it("runs a CSV dry-run then commits", async () => {
    h.roles = ["manager_l2"];
    api.importWatchlistCsv.mockResolvedValueOnce(DRY_RUN); // dry-run
    api.importWatchlistCsv.mockResolvedValueOnce({ ...DRY_RUN, committed: true }); // commit
    renderWatchlist();

    fireEvent.click(await rtl.findByRole("button", { name: /Import CSV/ }));
    const input = rtl.getByLabelText("Choose CSV file");
    const file = new File(["name,schema\nImported A,Person\n"], "e.csv", { type: "text/csv" });
    fireEvent.change(input, { target: { files: [file] } });

    // Dry-run summary shows valid/rejected counts.
    await rtl.findByTestId("import-summary");
    expect(api.importWatchlistCsv).toHaveBeenCalledWith(file, false);

    // Apply the import → commit call with commit=true.
    fireEvent.click(rtl.getByRole("button", { name: /Apply import/ }));
    await waitFor(() => expect(api.importWatchlistCsv).toHaveBeenCalledWith(file, true));
  });

  it("saves the current filterset as a view and re-applies it atomically (#103)", async () => {
    const promptSpy = vi.spyOn(window, "prompt").mockReturnValue("Inactive entries");
    renderWatchlist();
    await rtl.findByText("Demo Watchlist Person");

    // Build a filterset, then save it as a named view.
    fireEvent.click(rtl.getByRole("button", { name: /^Inactive/ }));
    await waitFor(() => expect(api.listWatchlist).toHaveBeenLastCalledWith("inactive", ""));
    fireEvent.click(rtl.getByRole("button", { name: /Saved views/ }));
    fireEvent.click(rtl.getByRole("button", { name: /Save current view/ }));
    // Persisted under the documented key, scoped to the page.
    expect(JSON.parse(localStorage.getItem("aml.analyst.views.v1")!).watchlist[0]).toEqual({
      name: "Inactive entries",
      params: { status: "inactive" },
    });

    // Move away, then re-apply the saved view → status restored + server re-query.
    fireEvent.click(rtl.getByRole("button", { name: /^Active/ }));
    await waitFor(() => expect(api.listWatchlist).toHaveBeenLastCalledWith("active", ""));
    fireEvent.click(rtl.getByRole("button", { name: /Saved views/ }));
    fireEvent.click(rtl.getByRole("button", { name: "Inactive entries" }));
    await waitFor(() => expect(api.listWatchlist).toHaveBeenLastCalledWith("inactive", ""));
    promptSpy.mockRestore();
  });

  it("manager bulk-deactivates the selection through one confirm + per-row report (#102)", async () => {
    h.roles = ["manager_l2"];
    const second = { ...SEED_ENTRY, id: "demo-bl-002", name: "Second Person" };
    api.listWatchlist.mockResolvedValue([SEED_ENTRY, second]);
    api.deactivateWatchlistEntry.mockImplementation((id: string) =>
      Promise.resolve({ ...SEED_ENTRY, id, status: "inactive" }),
    );
    renderWatchlist();
    await rtl.findByText("Demo Watchlist Person");

    // Select all visible rows → the contextual bar appears with a bulk action.
    fireEvent.click(rtl.getByRole("checkbox", { name: "Select all rows" }));
    expect(rtl.getByText("2 selected")).toBeInTheDocument();
    const bar = rtl.getByRole("region", { name: /Bulk actions/ });
    fireEvent.click(within(bar).getByRole("button", { name: "Deactivate" }));

    // One confirm dialog covers the whole batch.
    const dialog = await rtl.findByRole("dialog", { name: /Deactivating 2 entries/ });
    expect(api.deactivateWatchlistEntry).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Deactivate" }));

    // Each selected entry is deactivated; the report confirms both succeeded.
    await waitFor(() => expect(api.deactivateWatchlistEntry).toHaveBeenCalledTimes(2));
    expect(api.deactivateWatchlistEntry).toHaveBeenCalledWith("demo-bl-001");
    expect(api.deactivateWatchlistEntry).toHaveBeenCalledWith("demo-bl-002");
    const report = await rtl.findByRole("dialog", { name: /Deactivating 2 entries/ });
    expect(within(report).getByText("2 succeeded")).toBeInTheDocument();
  });

  it("offers no bulk deactivate to a non-manager (Requires-manager note) (#102)", async () => {
    renderWatchlist();
    await rtl.findByText("Demo Watchlist Person");
    fireEvent.click(rtl.getByRole("checkbox", { name: "Select all rows" }));
    const bar = rtl.getByRole("region", { name: /Bulk actions/ });
    expect(within(bar).queryByRole("button", { name: "Deactivate" })).toBeNull();
    expect(within(bar).getByText("Requires manager")).toBeInTheDocument();
  });
});
