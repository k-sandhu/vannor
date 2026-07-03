import { beforeEach, describe, expect, it } from "vitest";
import { render, screen as rtl, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../i18n";
import { LanguageToggle } from "./LanguageToggle";

describe("LanguageToggle + RTL", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("switches to Arabic and flips the document direction to rtl", async () => {
    render(<LanguageToggle />);
    // Segmented control: EN is active, عربي switches to Arabic.
    const arBtn = rtl.getByRole("button", { name: "عربي" });
    expect(rtl.getByRole("button", { name: "EN" })).toBeInTheDocument();
    expect(document.documentElement.getAttribute("dir")).toBe("ltr");

    await userEvent.click(arBtn);

    await waitFor(() => expect(i18n.language).toBe("ar"));
    await waitFor(() => expect(document.documentElement.getAttribute("dir")).toBe("rtl"));
    expect(arBtn).toHaveAttribute("aria-pressed", "true");
  });
});
