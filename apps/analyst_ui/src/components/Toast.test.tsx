import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../i18n";
import { ToastProvider, useToast } from "./Toast";

function Trigger({ kind }: { kind: "success" | "error" }) {
  const { toast } = useToast();
  return (
    <button type="button" onClick={() => toast(kind === "error" ? "boom" : "saved", kind)}>
      fire
    </button>
  );
}

describe("Toast a11y (issue #361)", () => {
  it("announces error toasts assertively (role=alert)", async () => {
    render(
      <ToastProvider>
        <Trigger kind="error" />
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "fire" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("boom");
  });

  it("keeps success toasts polite (role=status)", async () => {
    render(
      <ToastProvider>
        <Trigger kind="success" />
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "fire" }));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("saved");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("labels the dismiss button through i18n (localized close)", async () => {
    render(
      <ToastProvider>
        <Trigger kind="success" />
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "fire" }));
    // The accessible name comes from the i18n bundle, not a hardcoded string.
    expect(
      await screen.findByRole("button", { name: i18n.t("close") }),
    ).toBeInTheDocument();
  });
});
