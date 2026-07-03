import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const emptyAnalytics = {
  screens: 0,
  totalCandidates: 0,
  openCases: 0,
  highRisk: 0,
  riskDistribution: { high: 0, medium: 0, low: 0 },
  casesByStatus: {},
  activity: [],
};

/** One hit of every type, the way the gateway's /search serializes them. */
const HITS = {
  customer: {
    type: "customer",
    id: "cu1",
    ref: "CUST-000001",
    title: "Vladimir Putin",
    status: "pending",
    risk: "high",
    ts: 1,
  },
  case: {
    type: "case",
    id: "c1",
    ref: "CASE-0001",
    title: "Vladimir Putin",
    status: "open",
    risk: "high",
    ts: 1,
  },
  alert: {
    type: "alert",
    id: "a1",
    ref: "ALRT-0001",
    title: "Vladimir Putin",
    status: "new",
    severity: "critical",
    typology: "sanctions",
    ts: 1,
  },
  watchlist: {
    type: "watchlist",
    id: "wl-77",
    title: "Vladimir Putin",
    status: "active",
    ts: 1,
  },
  transaction: {
    type: "transaction",
    id: "t1",
    ref: "TX-1001",
    title: "Vladimir Putin",
    amount: 9000,
    currency: "USD",
    channel: "cash",
    ts: 1,
  },
  screening: {
    type: "screening",
    id: "h1",
    title: "Vladimir Putin",
    risk: "high",
    total: 3,
    ts: 1,
  },
} as const;

type AnyHit = Record<string, unknown>;

function makeResponse(perType: Partial<Record<keyof typeof HITS, { hits: AnyHit[]; total?: number }>>) {
  const order: (keyof typeof HITS)[] = [
    "customer",
    "case",
    "alert",
    "watchlist",
    "transaction",
    "screening",
  ];
  return {
    query: "putin",
    groups: order.map((type) => ({
      type,
      total: perType[type]?.total ?? perType[type]?.hits.length ?? 0,
      hits: perType[type]?.hits ?? [],
    })),
  };
}

const FULL = makeResponse(
  Object.fromEntries(Object.entries(HITS).map(([k, h]) => [k, { hits: [h] }])),
);

const globalSearch = vi.fn();

vi.mock("../api", () => ({
  listHistory: vi.fn(async () => []),
  listCases: vi.fn(async () => []),
  getAnalytics: vi.fn(async () => emptyAnalytics),
  createCase: vi.fn(),
  setCaseStatusApi: vi.fn(),
  addCaseNoteApi: vi.fn(),
  globalSearch: (...a: unknown[]) => globalSearch(...a),
}));

import "../i18n";
import { takeJump } from "../lib/jump";
import { takePrefill } from "../lib/prefill";
import { RouterProvider } from "../router";
import { StoreProvider } from "../store";
import { GlobalSearch } from "./GlobalSearch";

function setup() {
  return render(
    <RouterProvider>
      <StoreProvider>
        <GlobalSearch />
      </StoreProvider>
    </RouterProvider>,
  );
}

async function searchFor(user: ReturnType<typeof userEvent.setup>, text = "putin") {
  await user.type(rtl.getByRole("textbox", { name: "Search" }), text);
  await rtl.findByRole("listbox");
}

describe("GlobalSearch (unified /search)", () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = "";
    globalSearch.mockReset().mockResolvedValue(FULL);
  });

  it("renders one group per entity type from a single endpoint call", async () => {
    const user = userEvent.setup();
    setup();
    await searchFor(user);

    await waitFor(() => expect(globalSearch).toHaveBeenCalledWith("putin"));
    expect(rtl.getAllByText("Vladimir Putin").length).toBeGreaterThan(0); // customer/title text
    expect(rtl.getByText("CASE-0001")).toBeInTheDocument(); // case
    expect(rtl.getByText("ALRT-0001")).toBeInTheDocument(); // alert
    expect(rtl.getAllByText("Vladimir Putin").length).toBeGreaterThanOrEqual(4);
    expect(rtl.getByText("Screening runs")).toBeInTheDocument(); // screening group label
  });

  it("does not query below two characters", async () => {
    const user = userEvent.setup();
    setup();
    await user.type(rtl.getByRole("textbox", { name: "Search" }), "p");
    expect(rtl.queryByRole("listbox")).not.toBeInTheDocument();
    expect(globalSearch).not.toHaveBeenCalled();
  });

  it("deep-links every result type through the jump hand-off", async () => {
    const user = userEvent.setup();
    setup();
    const expectJump = async (
      optionName: RegExp,
      hash: string,
      target: Parameters<typeof takeJump>[0] | null,
      id?: string,
    ) => {
      await searchFor(user);
      await user.click(await rtl.findByRole("option", { name: optionName }));
      expect(window.location.hash).toBe(hash);
      if (target) expect(takeJump(target)).toBe(id);
      window.location.hash = "";
    };

    await expectJump(/CUST-000001/, "#/customers", "customers", "cu1");
    await expectJump(/CASE-0001/, "#/cases", "cases", "c1");
    await expectJump(/ALRT-0001/, "#/alerts", "alerts", "a1");
    await expectJump(/wl-77/i, "#/watchlist", "watchlist", "wl-77");
    await expectJump(/TX-1001/, "#/transactions", "transactions", "t1");
    await expectJump(/3 candidates/, "#/history", "historySubject", "Vladimir Putin");
  });

  it("supports arrow-key navigation and Enter selection", async () => {
    const user = userEvent.setup();
    setup();
    await searchFor(user);

    await rtl.findByText("CASE-0001"); // results are in before navigating them

    // Nothing is active until the user arrows down (Enter alone picks the
    // first hit); two ArrowDowns land on the case hit.
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(window.location.hash).toBe("#/cases");
    expect(takeJump("cases")).toBe("c1");
  });

  it.each([
    ["customer", "#/customers?q=putin"],
    ["case", "#/cases?q=putin"],
    ["alert", "#/alerts?q=putin"],
    ["watchlist", "#/watchlist?q=putin"],
    ["transaction", "#/transactions?q=putin"],
    ["screening", "#/history?q=putin"],
  ] as const)("carries the search term to the %s listing from +N more", async (type, hash) => {
    globalSearch.mockResolvedValue(makeResponse({ [type]: { hits: [HITS[type]], total: 7 } }));
    const user = userEvent.setup();
    setup();
    await searchFor(user);

    const more = await rtl.findByRole("button", { name: "+6 more" });
    await user.click(more);
    expect(window.location.hash).toBe(hash);
  });

  it("offers ad-hoc screening so a zero-hit search never dead-ends", async () => {
    globalSearch.mockResolvedValue(makeResponse({}));
    const user = userEvent.setup();
    setup();
    await searchFor(user);

    await user.click(await rtl.findByRole("option", { name: /Screen .putin./ }));
    expect(window.location.hash).toBe("#/screening");
    expect(takePrefill()?.name).toBe("putin");
  });

  it("focuses the input on Ctrl+K and closes on Escape", async () => {
    const user = userEvent.setup();
    setup();

    await user.keyboard("{Control>}k{/Control}");
    const input = rtl.getByRole("textbox", { name: "Search" });
    expect(input).toHaveFocus();

    await user.type(input, "putin");
    expect(await rtl.findByRole("listbox")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(rtl.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("ignores stale responses that resolve after a newer query", async () => {
    const user = userEvent.setup();
    let releaseFirst!: (v: unknown) => void;
    globalSearch
      .mockImplementationOnce(
        () => new Promise((resolve) => (releaseFirst = resolve)),
      )
      .mockResolvedValueOnce(makeResponse({ watchlist: { hits: [HITS.watchlist] } }));
    setup();

    const input = rtl.getByRole("textbox", { name: "Search" });
    await user.type(input, "pu");
    await waitFor(() => expect(globalSearch).toHaveBeenCalledTimes(1));
    await user.type(input, "tin");
    await waitFor(() => expect(globalSearch).toHaveBeenCalledTimes(2));
    expect(await rtl.findByText("Vladimir Putin")).toBeInTheDocument();

    releaseFirst(FULL); // the stale full payload must not clobber the newer result
    await waitFor(() =>
      expect(rtl.queryByText("TX-1001")).not.toBeInTheDocument(),
    );
  });
});
