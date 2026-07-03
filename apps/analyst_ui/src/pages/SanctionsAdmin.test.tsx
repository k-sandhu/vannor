import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";

// Mutable role set so each test can act as analyst or admin.
const h = vi.hoisted(() => ({ roles: ["admin"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "admin1",
  roles: () => h.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({
  getSanctionsStatus: vi.fn(),
  triggerSanctionsRefresh: vi.fn(),
  publishWatchlist: vi.fn(),
  listSanctionsLists: vi.fn(),
}));
vi.mock("../api", () => api);

// The page navigates to Watchlist via the router; stub it so the page renders
// without a RouterProvider. `useRouterOptional` is used by the shared
// SectionHeader/Breadcrumbs chrome — return null so it renders no trail.
const nav = vi.hoisted(() => ({ navigate: vi.fn(), route: "sanctions" }));
vi.mock("../router", () => ({
  useRouter: () => nav,
  useRouterOptional: () => null,
}));

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { SanctionsAdmin } from "./SanctionsAdmin";

const STATUS = {
  datasets: [],
  activeDataset: "all",
  indexStatus: "ok",
  yenteVersion: "5.3.0",
  managedWatchlistCount: 3,
  managedWatchlistPendingPublish: 3,
  lastRefreshRequestedTs: null,
  lastRefreshRequestedBy: null,
  lastPublishedTs: null,
  lastPublishedBy: null,
  lastPublishedVersion: null,
  publishedEntryCount: null,
  pendingPublish: 3,
};

// The constituent lists the explorer renders (GET /sanctions/lists, #307).
const LISTS = {
  lists: [
    {
      name: "us_ofac_sdn",
      title: "OFAC Specially Designated Nationals (SDN) List",
      category: "sanctions",
      entityCount: 12_000,
      lastExport: 1_781_751_600_000,
      sourceUrl: "https://sanctionssearch.ofac.treas.gov/",
      description: "The US Treasury OFAC list of Specially Designated Nationals.",
      meaning: "A true match is a blocked person: property is frozen and dealing prohibited.",
      authority: "US Department of the Treasury — OFAC",
    },
    {
      name: "wd_peps",
      title: "Wikidata Politically Exposed Persons",
      category: "pep",
      entityCount: 80_000,
      lastExport: 1_781_751_600_000,
      sourceUrl: null,
      description: "Politically exposed persons derived from Wikidata.",
      meaning: "A match mandates enhanced due diligence and source-of-wealth checks.",
      authority: "OpenSanctions (derived from Wikidata)",
    },
    {
      name: "demo_local_blacklist",
      title: "Demo Local Blacklist (DEMO — fake entities)",
      category: "sanctions",
      entityCount: 7,
      lastExport: null,
      sourceUrl: null,
      description: "The platform's locally-managed custom watchlist.",
      meaning: "A match is an internal designation treated like a sanctions hit.",
      authority: "This institution (locally managed watchlist)",
    },
  ],
  total: 3,
  coverageVerified: true,
};

function renderPage() {
  return render(
    <ToastProvider>
      <SanctionsAdmin />
    </ToastProvider>,
  );
}

beforeEach(() => {
  h.roles = ["admin"];
  vi.clearAllMocks();
  api.getSanctionsStatus.mockResolvedValue(structuredClone(STATUS));
  api.listSanctionsLists.mockResolvedValue(structuredClone(LISTS));
});

describe("SanctionsAdmin", () => {
  it("gates non-admins (no status fetch)", async () => {
    h.roles = ["analyst_l1"];
    renderPage();
    expect(await rtl.findByText(/administrator role/i)).toBeTruthy();
    expect(api.getSanctionsStatus).not.toHaveBeenCalled();
  });

  it("renders the operational status (coverage + managed watchlist)", async () => {
    renderPage();
    // Full coverage (active === "all") → no warning.
    expect(await rtl.findByText(/Full coverage/i)).toBeTruthy();
    // Managed watchlist counts.
    expect(rtl.getByText(/3 managed entries/i)).toBeTruthy();
    // Pending-publish gap (3 changes not yet published).
    expect(rtl.getByText(/3 change\(s\) not yet published/i)).toBeTruthy();
    // Never published yet (the version line shows the not-yet-published label).
    expect(rtl.getByText(/^not yet published$/i)).toBeTruthy();
  });

  // --- list explorer (#307) --------------------------------------------------

  it("renders the searchable list explorer with category badges", async () => {
    renderPage();
    // The constituent lists surface (title + machine name).
    expect(await rtl.findByText(/OFAC Specially Designated/i)).toBeTruthy();
    expect(rtl.getByText("us_ofac_sdn")).toBeTruthy();
    expect(rtl.getByText(/Wikidata Politically Exposed/i)).toBeTruthy();
    // Category badges render (sanctions + PEP present). "PEP" also appears as a
    // filter chip, so assert ≥1 rather than a unique match.
    expect(rtl.getAllByText(/^Sanctions$/i).length).toBeGreaterThan(0);
    expect(rtl.getAllByText(/^PEP$/i).length).toBeGreaterThan(0);
    // Entity counts.
    expect(rtl.getByText("12,000")).toBeTruthy();
  });

  it("search box filters the explorer by name/title", async () => {
    renderPage();
    await rtl.findByText(/OFAC Specially Designated/i);
    const search = rtl.getByLabelText(/search screening lists/i);
    fireEvent.change(search, { target: { value: "wikidata" } });
    // Only the PEP list survives.
    expect(rtl.getByText(/Wikidata Politically Exposed/i)).toBeTruthy();
    expect(rtl.queryByText(/OFAC Specially Designated/i)).toBeNull();
  });

  it("category filter narrows the explorer", async () => {
    renderPage();
    await rtl.findByText(/OFAC Specially Designated/i);
    // Click the PEP filter chip (the filter group, not a badge).
    const group = rtl.getByRole("group", { name: /category/i });
    fireEvent.click(within(group).getByRole("button", { name: /^PEP$/i }));
    expect(rtl.getByText(/Wikidata Politically Exposed/i)).toBeTruthy();
    expect(rtl.queryByText(/OFAC Specially Designated/i)).toBeNull();
  });

  it("a row expands to reveal the what-being-on-it-means detail", async () => {
    renderPage();
    const cell = await rtl.findByText(/OFAC Specially Designated/i);
    // The meaning is hidden until the row is expanded.
    expect(rtl.queryByText(/blocked person/i)).toBeNull();
    fireEvent.click(cell);
    expect(await rtl.findByText(/blocked person/i)).toBeTruthy();
    // The authority + meaning label surface in the expanded panel.
    expect(rtl.getByText(/What being on this list means/i)).toBeTruthy();
    expect(rtl.getByText(/US Department of the Treasury/i)).toBeTruthy();
  });

  it("shows a no-results state when search matches nothing", async () => {
    renderPage();
    await rtl.findByText(/OFAC Specially Designated/i);
    fireEvent.change(rtl.getByLabelText(/search screening lists/i), {
      target: { value: "zzzznomatch" },
    });
    expect(rtl.getByText(/No lists match/i)).toBeTruthy();
  });

  it("shows the catalog-verified coverage indicator when proven (#307 review P1)", async () => {
    renderPage();
    await rtl.findByText(/OFAC Specially Designated/i);
    expect(rtl.getByText(/Coverage verified from the live catalog/i)).toBeTruthy();
    expect(rtl.queryByText(/Could not verify coverage/i)).toBeNull();
  });

  it("warns when coverage could not be verified — never asserts unproven scope (#307 review P1)", async () => {
    api.listSanctionsLists.mockResolvedValue({
      lists: [structuredClone(LISTS).lists[2]], // only the local list could be proven
      total: 1,
      coverageVerified: false,
    });
    renderPage();
    await rtl.findByText(/Demo Local Blacklist/i);
    expect(rtl.getByText(/Could not verify coverage from the live catalog/i)).toBeTruthy();
    expect(rtl.queryByText(/Coverage verified from the live catalog/i)).toBeNull();
  });

  // --- operational actions (unchanged) --------------------------------------

  it("shows the last-published snapshot state when present", async () => {
    api.getSanctionsStatus.mockResolvedValue({
      ...structuredClone(STATUS),
      pendingPublish: 0,
      lastPublishedTs: 1_781_751_600_000,
      lastPublishedBy: "admin1",
      lastPublishedVersion: 1_781_751_600_000,
      publishedEntryCount: 3,
    });
    renderPage();
    expect(await rtl.findByText(/up to date/i)).toBeTruthy();
    expect(rtl.getByText("1781751600000")).toBeTruthy();
    expect(rtl.getByText(/by admin1/i)).toBeTruthy();
    expect(rtl.getByText(/3 entries in snapshot/i)).toBeTruthy();
  });

  it("publish → confirm → toast → reloads status", async () => {
    api.publishWatchlist.mockResolvedValue({
      status: "published",
      message: "Published 3 active watchlist entries.",
      version: 1_781_751_600_000,
      key: "watchlist-published/v1781751600000/local_blacklist.json",
      entryCount: 3,
      publishedTs: 1_781_751_600_000,
      publishedBy: "admin1",
    });
    renderPage();

    fireEvent.click(await rtl.findByRole("button", { name: /^publish$/i }));
    fireEvent.click(await rtl.findByRole("button", { name: /publish snapshot/i }));

    await waitFor(() => expect(api.publishWatchlist).toHaveBeenCalledTimes(1));
    expect(await rtl.findByText(/screens the new snapshot on its next reindex/i)).toBeTruthy();
    await waitFor(() => expect(api.getSanctionsStatus).toHaveBeenCalledTimes(2));
  });

  it("does not publish if the confirm is cancelled", async () => {
    renderPage();
    fireEvent.click(await rtl.findByRole("button", { name: /^publish$/i }));
    fireEvent.click(await rtl.findByRole("button", { name: /cancel/i }));
    expect(api.publishWatchlist).not.toHaveBeenCalled();
  });

  it("warns when screening is narrowed below 'all'", async () => {
    api.getSanctionsStatus.mockResolvedValue({
      ...structuredClone(STATUS),
      activeDataset: "default",
    });
    renderPage();
    expect(await rtl.findByText(/narrowed/i)).toBeTruthy();
  });

  it("refresh → confirm → toast → reloads status", async () => {
    api.triggerSanctionsRefresh.mockResolvedValue({
      status: "requested",
      message: "Refresh requested.",
      requestedTs: 123,
      requestedBy: "admin1",
    });
    renderPage();

    fireEvent.click(await rtl.findByRole("button", { name: /refresh data sources/i }));
    fireEvent.click(await rtl.findByRole("button", { name: /request refresh/i }));

    await waitFor(() => expect(api.triggerSanctionsRefresh).toHaveBeenCalledTimes(1));
    expect(await rtl.findByText(/reindexes on its next restart/i)).toBeTruthy();
    await waitFor(() => expect(api.getSanctionsStatus).toHaveBeenCalledTimes(2));
  });

  it("does not refresh if the confirm is cancelled", async () => {
    renderPage();
    fireEvent.click(await rtl.findByRole("button", { name: /refresh data sources/i }));
    fireEvent.click(await rtl.findByRole("button", { name: /cancel/i }));
    expect(api.triggerSanctionsRefresh).not.toHaveBeenCalled();
  });
});
