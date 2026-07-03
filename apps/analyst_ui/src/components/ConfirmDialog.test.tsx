import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import "../i18n";
import { ConfirmDialog, useConfirm } from "./ConfirmDialog";

describe("ConfirmDialog", () => {
  it("renders a modal dialog with the title, message and themed actions", () => {
    render(
      <ConfirmDialog
        title="Deactivate entry?"
        message="It stays in the audit trail."
        confirmLabel="Deactivate"
        danger
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const dialog = rtl.getByRole("dialog", { name: "Deactivate entry?" });
    expect(dialog).toBeInTheDocument();
    expect(rtl.getByText("It stays in the audit trail.")).toBeInTheDocument();
    // Destructive confirm wears the danger variant.
    expect(rtl.getByRole("button", { name: "Deactivate" }).className).toMatch(/danger/);
  });

  it("fires onConfirm when the confirm button is clicked", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        title="Reset?"
        message="Are you sure?"
        confirmLabel="Reset"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    fireEvent.click(rtl.getByRole("button", { name: "Reset" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("fires onCancel from the cancel button and the overlay, never onConfirm", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = render(
      <ConfirmDialog title="Reset?" message="Sure?" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    fireEvent.click(rtl.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Clicking the dimmed overlay also cancels.
    rerender(
      <ConfirmDialog title="Reset?" message="Sure?" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    const overlay = document.querySelector(".drawer-ov") as HTMLElement;
    fireEvent.click(overlay);
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("cancels on Escape without confirming", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<ConfirmDialog title="Reset?" message="Sure?" onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("moves focus to the confirm button when it opens", async () => {
    render(<ConfirmDialog title="Reset?" message="Sure?" confirmLabel="Reset" onConfirm={() => {}} onCancel={() => {}} />);
    await waitFor(() => expect(rtl.getByRole("button", { name: "Reset" })).toHaveFocus());
  });
});

describe("useConfirm", () => {
  function Harness() {
    const [confirm, dialog] = useConfirm();
    return (
      <div>
        <button
          type="button"
          onClick={async () => {
            const ok = await confirm({ title: "Delete?", message: "No undo." });
            if (ok) (document.getElementById("out") as HTMLElement).textContent = "confirmed";
            else (document.getElementById("out") as HTMLElement).textContent = "cancelled";
          }}
        >
          Open
        </button>
        <span id="out" />
        {dialog}
      </div>
    );
  }

  it("resolves true when confirmed and false when cancelled", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    // No dialog until requested.
    expect(rtl.queryByRole("dialog")).toBeNull();

    await user.click(rtl.getByRole("button", { name: "Open" }));
    expect(rtl.getByRole("dialog", { name: "Delete?" })).toBeInTheDocument();
    await user.click(rtl.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(document.getElementById("out")?.textContent).toBe("confirmed"));
    // Dialog closes after resolving.
    expect(rtl.queryByRole("dialog")).toBeNull();

    await user.click(rtl.getByRole("button", { name: "Open" }));
    await user.click(rtl.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.getElementById("out")?.textContent).toBe("cancelled"));
    expect(rtl.queryByRole("dialog")).toBeNull();
  });
});
