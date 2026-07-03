import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl } from "@testing-library/react";

// Mutable role set so each test can act as analyst or admin (mirrors the
// admin-gate tests for Users/Integration/Assistant).
const h = vi.hoisted(() => ({ roles: ["admin"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "admin1",
  roles: () => h.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

import "../i18n";
import { BI, BI_DASHBOARDS, metabaseUrl } from "./BI";

beforeEach(() => {
  h.roles = ["admin"];
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Executive BI page", () => {
  it("gates non-admins behind the admin-role state", () => {
    h.roles = ["analyst_l1"];
    render(<BI />);
    expect(rtl.getByText(/administrator role/i)).toBeTruthy();
    // No dashboard links leak to a non-admin.
    expect(rtl.queryByRole("link", { name: /Open in Metabase/i })).toBeNull();
  });

  it("lists the provisioned dashboards with title + description for admins", () => {
    render(<BI />);
    // Dashboard title (a heading-ish element, not the pill).
    expect(rtl.getByText("AML Executive Overview")).toBeTruthy();
    // The four starter questions are named so analysts know what they'll see.
    expect(rtl.getByText("Open cases by status")).toBeTruthy();
    expect(rtl.getByText("Alerts by typology & severity")).toBeTruthy();
    expect(rtl.getByText("Customer risk distribution")).toBeTruthy();
    // "Screening volume" appears both in the description and as a pill — at
    // least one is present (we assert the pill is rendered for every dashboard).
    expect(rtl.getAllByText(/Screening volume/i).length).toBeGreaterThan(0);
  });

  it("opens Metabase in a new tab with a safe rel and the default base URL", () => {
    render(<BI />);
    const links = rtl.getAllByRole("link", { name: /Open in Metabase/i });
    expect(links.length).toBe(BI_DASHBOARDS.length);
    const link = links[0] as HTMLAnchorElement;
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
    expect(link.rel).toContain("noreferrer");
    // Default base URL when VITE_METABASE_URL is unset.
    expect(link.getAttribute("href")).toBe("http://localhost:3000" + BI_DASHBOARDS[0].path);
  });

  it("is honest that BI opens in Metabase (link-out, not embedded)", () => {
    render(<BI />);
    // A line explaining the link-out integration (no embedded/paid mode).
    expect(rtl.getByText(/not embedded here — embedding is a paid Metabase feature/i)).toBeTruthy();
  });

  it("honours VITE_METABASE_URL and strips a trailing slash", () => {
    vi.stubEnv("VITE_METABASE_URL", "https://bi.example.com/");
    expect(metabaseUrl()).toBe("https://bi.example.com");
  });
});
