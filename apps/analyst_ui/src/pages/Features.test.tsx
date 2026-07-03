import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Mock the docs bundle with a known FEATURE_CHECKLIST body so the Features page
// parses a deterministic structure.
vi.mock("../content/docs.generated", () => ({
  DOCS: [
    {
      slug: "FEATURE_CHECKLIST",
      path: "FEATURE_CHECKLIST.md",
      title: "Feature Checklist",
      category: "General",
      body: [
        "# Feature Checklist",
        "",
        "Last reviewed: 2026-06-18.",
        "",
        "## Status at a glance",
        "",
        "| Proposal module | Status | Summary |",
        "|---|---|---|",
        "| A. Hub | 🟡 Partial | Gateway proxy. |",
        "| F. Identity | 🟢 Strong | Keycloak SSO. |",
        "",
        "## Scope",
        "",
        "### B. Functional",
        "- [x] ✅ **Screening** is built.",
        "- [ ] 🟡 Monitoring is partial.",
        "- [ ] ⬜ STR generation is planned.",
        "",
      ].join("\n"),
    },
  ],
}));

import "../i18n";
import { Features } from "./Features";
import { RouterProvider } from "../router";

function renderFeatures() {
  window.location.hash = "#/features";
  return render(
    <RouterProvider>
      <Features />
    </RouterProvider>,
  );
}

describe("Features page", () => {
  beforeEach(() => {
    window.location.hash = "";
  });

  it("renders the modules-at-a-glance cards", () => {
    renderFeatures();
    expect(screen.getByText("A. Hub")).toBeInTheDocument();
    expect(screen.getByText("F. Identity")).toBeInTheDocument();
    expect(screen.getByText("Modules at a glance")).toBeInTheDocument();
  });

  it("classifies and counts checklist items", () => {
    renderFeatures();
    expect(screen.getByRole("button", { name: "All (3)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Implemented (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Partial (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Planned (1)" })).toBeInTheDocument();
    expect(screen.getByText("Screening", { exact: false })).toBeInTheDocument();
  });

  it("filters by status", async () => {
    const user = userEvent.setup();
    renderFeatures();
    await user.click(screen.getByRole("button", { name: "Planned (1)" }));
    expect(screen.getByText("STR generation is planned.")).toBeInTheDocument();
    expect(screen.queryByText("Monitoring is partial.")).not.toBeInTheDocument();
  });

  it("filters by free text", async () => {
    const user = userEvent.setup();
    renderFeatures();
    await user.type(screen.getByPlaceholderText("Filter features…"), "monitoring");
    expect(screen.getByText("Monitoring is partial.")).toBeInTheDocument();
    expect(screen.queryByText("STR generation is planned.")).not.toBeInTheDocument();
  });

  it("links to the full checklist in the Docs viewer", async () => {
    const user = userEvent.setup();
    renderFeatures();
    await user.click(screen.getByRole("button", { name: "Open the full checklist" }));
    expect(window.location.hash).toBe("#/docs?doc=FEATURE_CHECKLIST");
  });
});
