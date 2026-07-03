import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// A small, deterministic docs bundle so the page tests don't depend on the real
// repo docs (which evolve). lib/docs imports this module, so mocking it here
// controls everything the Docs page sees.
vi.mock("../content/docs.generated", () => ({
  DOCS: [
    {
      slug: "SCOPE_COVERAGE",
      path: "SCOPE_COVERAGE.md",
      title: "Scope Coverage",
      category: "General",
      body: "# Scope Coverage\n\nOverview body text.\n",
    },
    {
      slug: "ARCHITECTURE",
      path: "ARCHITECTURE.md",
      title: "Architecture",
      category: "General",
      body: "# Architecture\n\nSee [the scope](SCOPE_COVERAGE.md) for details.\n",
    },
    {
      slug: "architecture/decisions/0001-adr",
      path: "architecture/decisions/0001-adr.md",
      title: "ADR 1 Record decisions",
      category: "architecture",
      body: "# ADR 1\n\nThe decision body.\n",
    },
  ],
}));

import "../i18n";
import { Docs } from "./Docs";
import { RouterProvider } from "../router";

function renderDocs(hash = "#/docs") {
  window.location.hash = hash;
  return render(
    <RouterProvider>
      <Docs />
    </RouterProvider>,
  );
}

describe("Docs page", () => {
  beforeEach(() => {
    window.location.hash = "";
  });

  it("lists docs grouped by category and shows the default doc", () => {
    renderDocs();
    // Category headers (friendly labels).
    expect(screen.getByText("Overview")).toBeInTheDocument();
    expect(screen.getByText("Architecture decisions")).toBeInTheDocument();
    // Index entries.
    expect(screen.getByRole("button", { name: "Architecture" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ADR 1 Record decisions" })).toBeInTheDocument();
    // Default landing doc (SCOPE_COVERAGE) is rendered.
    expect(screen.getByText("Overview body text.")).toBeInTheDocument();
  });

  it("opens a doc from the index", async () => {
    const user = userEvent.setup();
    renderDocs();
    await user.click(screen.getByRole("button", { name: "ADR 1 Record decisions" }));
    expect(screen.getByText("The decision body.")).toBeInTheDocument();
    expect(window.location.hash).toContain("doc=architecture%2Fdecisions%2F0001-adr");
  });

  it("deep-links to a doc via ?doc= and rewrites inter-doc links", () => {
    renderDocs("#/docs?doc=ARCHITECTURE");
    const link = screen.getByRole("link", { name: "the scope" });
    expect(link).toHaveAttribute("href", "#/docs?doc=SCOPE_COVERAGE");
  });

  it("filters the index", async () => {
    const user = userEvent.setup();
    renderDocs();
    await user.type(screen.getByPlaceholderText("Filter documents…"), "ADR");
    expect(screen.getByRole("button", { name: "ADR 1 Record decisions" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Architecture" })).not.toBeInTheDocument();
  });
});
