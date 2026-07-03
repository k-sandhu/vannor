import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

import { DEFAULT_SETTINGS } from "../types";

const store = vi.hoisted(() => ({
  resetSettings: vi.fn(),
  updateSettings: vi.fn(),
}));
vi.mock("../store", () => ({
  useStore: () => ({
    settings: DEFAULT_SETTINGS,
    updateSettings: store.updateSettings,
    resetSettings: store.resetSettings,
  }),
}));

import i18n from "../i18n";
import { ToastProvider } from "../components/Toast";
import { Settings } from "./Settings";

function renderSettings() {
  return render(
    <ToastProvider>
      <Settings />
    </ToastProvider>,
  );
}

describe("Settings reset", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    store.resetSettings.mockReset();
    store.updateSettings.mockReset();
  });

  it("resets only after confirming in the in-app dialog", async () => {
    renderSettings();
    fireEvent.click(rtl.getByRole("button", { name: "Reset to defaults" }));

    // Themed confirm dialog (no native window.confirm).
    const dialog = await rtl.findByRole("dialog");
    expect(store.resetSettings).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset to defaults" }));

    // confirm() resolves on a microtask, so the reset runs just after the click.
    await waitFor(() => expect(store.resetSettings).toHaveBeenCalledTimes(1));
  });

  it("uses the shared responsive card grid for the settings cards", () => {
    const { container } = renderSettings();
    expect(container.querySelector(".responsive-card-grid")).toBeInTheDocument();
  });

  it("shows a fixed-coverage note instead of a dataset chooser (BF-22 / #149)", () => {
    renderSettings();
    expect(rtl.getByText(/Screening always runs against all lists/)).toBeInTheDocument();
    // The dataset <select> is gone; the only combobox left is the entity-type one.
    expect(rtl.getAllByRole("combobox")).toHaveLength(1);
  });

  it("does not reset when the confirm is cancelled", async () => {
    renderSettings();
    fireEvent.click(rtl.getByRole("button", { name: "Reset to defaults" }));
    const dialog = await rtl.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(rtl.queryByRole("dialog")).toBeNull());
    expect(store.resetSettings).not.toHaveBeenCalled();
  });
});
