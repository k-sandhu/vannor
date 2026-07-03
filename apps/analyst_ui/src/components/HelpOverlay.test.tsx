import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../i18n";
import { HelpOverlay } from "./HelpOverlay";
import { RouterProvider } from "../router";

function renderOverlay() {
  return render(
    <RouterProvider>
      <HelpOverlay />
    </RouterProvider>,
  );
}

describe("HelpOverlay", () => {
  beforeEach(() => {
    window.location.hash = "#/dashboard";
  });

  it("exposes a trigger and links to both standalone pages", () => {
    renderOverlay();
    expect(screen.getByRole("button", { name: "Docs & features" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Documentation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Features" })).toBeInTheDocument();
  });

  it("toggles open on trigger click (for touch/keyboard)", async () => {
    const user = userEvent.setup();
    renderOverlay();
    const trigger = screen.getByRole("button", { name: "Docs & features" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("navigates to the Documentation page", async () => {
    const user = userEvent.setup();
    renderOverlay();
    await user.click(screen.getByRole("button", { name: "Documentation" }));
    expect(window.location.hash).toBe("#/docs");
  });

  it("navigates to the Features page", async () => {
    const user = userEvent.setup();
    renderOverlay();
    await user.click(screen.getByRole("button", { name: "Features" }));
    expect(window.location.hash).toBe("#/features");
  });

  it("closes on Escape once opened (the popover dismissal contract it previously lacked)", async () => {
    const user = userEvent.setup();
    renderOverlay();
    const trigger = screen.getByRole("button", { name: "Docs & features" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on an outside click", async () => {
    const user = userEvent.setup();
    renderOverlay();
    const trigger = screen.getByRole("button", { name: "Docs & features" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await user.click(document.body);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});
