import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({
  getNetworkOverview: vi.fn(),
  getNetworkDetail: vi.fn(),
  getCustomerNetwork: vi.fn(),
  findNetworkPath: vi.fn(),
}));
vi.mock("../api", () => api);

const jump = vi.hoisted(() => ({
  jumpTo: vi.fn(),
  peekJump: vi.fn(() => null),
  clearJump: vi.fn(),
  setJump: vi.fn(),
  takeJump: vi.fn(),
  takeJumpRef: vi.fn(),
}));
vi.mock("../lib/jump", () => jump);

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { RouterProvider } from "../router";
import { Network } from "./Network";

const CUSTOMERS = [
  { id: "cu1", kind: "customer", label: "Alice", degree: 1, ref: "CUST-1", risk: "high", flags: [], sanctioned: false },
  { id: "cu2", kind: "customer", label: "Bob", degree: 1, ref: "CUST-2", risk: "low", flags: [], sanctioned: false },
  { id: "cu3", kind: "customer", label: "Carol", degree: 1, ref: "CUST-3", risk: "medium", flags: ["pep"], sanctioned: false },
];
const CP = { id: "cp:nexus holdings", kind: "counterparty", label: "Nexus Holdings", degree: 3, flags: [], sanctioned: false, country: "ae" };

const SUMMARY = {
  id: "net:cu1",
  risk: "high",
  reasons: ["funnel: Nexus Holdings shared by 3 customers"],
  size: 4,
  customerCount: 3,
  counterpartyCount: 1,
  flagged: false,
  customers: [
    { id: "cu1", ref: "CUST-1", name: "Alice", risk: "high" },
    { id: "cu2", ref: "CUST-2", name: "Bob", risk: "low" },
    { id: "cu3", ref: "CUST-3", name: "Carol", risk: "medium" },
  ],
  sharedCounterparties: [{ id: CP.id, name: "Nexus Holdings", country: "ae", customerCount: 3, sanctioned: false }],
};

const OVERVIEW = {
  entityCount: 4,
  customerCount: 3,
  counterpartyCount: 1,
  linkCount: 3,
  networkCount: 1,
  funnelCount: 1,
  networks: [SUMMARY],
};

const GRAPH = {
  nodes: [...CUSTOMERS, CP],
  edges: [
    { source: "cu1", target: CP.id, txnCount: 2, totalAmount: 200, currencies: ["USD"], txnRefs: ["a"], flagged: false, lastTs: 0 },
    { source: "cu2", target: CP.id, txnCount: 1, totalAmount: 100, currencies: ["USD"], txnRefs: ["b"], flagged: false, lastTs: 0 },
    { source: "cu3", target: CP.id, txnCount: 1, totalAmount: 100, currencies: ["USD"], txnRefs: ["c"], flagged: false, lastTs: 0 },
  ],
  center: null,
  truncated: false,
  summary: SUMMARY,
};

function renderNetwork() {
  return render(
    <RouterProvider>
      <ToastProvider>
        <Network />
      </ToastProvider>
    </RouterProvider>,
  );
}

describe("Network analysis", () => {
  beforeEach(() => {
    window.location.hash = "";
    Object.values(api).forEach((m) => (m as ReturnType<typeof vi.fn>).mockReset());
    jump.jumpTo.mockReset();
    jump.peekJump.mockReturnValue(null);
    api.getNetworkOverview.mockResolvedValue(OVERVIEW);
    api.getNetworkDetail.mockResolvedValue(GRAPH);
    api.getCustomerNetwork.mockResolvedValue(GRAPH);
    api.findNetworkPath.mockResolvedValue({
      found: true,
      hops: 2,
      nodes: [CUSTOMERS[0], CP, CUSTOMERS[1]],
      edges: [],
    });
  });

  it("renders graph-wide stats and the ranked networks list", async () => {
    renderNetwork();
    expect(await rtl.findByText("Network analysis")).toBeInTheDocument();
    // Funnel KPI shows the count.
    const funnel = rtl.getByText("Funnels").closest(".kpi")!;
    expect(within(funnel as HTMLElement).getByText("1")).toBeInTheDocument();
    // The network row surfaces its top shared counterparty + risk.
    expect(rtl.getByText("Nexus Holdings")).toBeInTheDocument();
    expect(rtl.getByText("funnel: Nexus Holdings shared by 3 customers")).toBeInTheDocument();
  });

  it("loads and renders a network's graph when a network is selected", async () => {
    const user = userEvent.setup();
    renderNetwork();
    await rtl.findByText("Network analysis");
    // Click the network row.
    await user.click(rtl.getByText("funnel: Nexus Holdings shared by 3 customers"));
    await waitFor(() => expect(api.getNetworkDetail).toHaveBeenCalledWith("net:cu1"));
    // Customer + counterparty nodes are rendered as clickable graph nodes.
    expect(await rtl.findByTestId("net-node-cu1")).toBeInTheDocument();
    expect(rtl.getByTestId("net-node-cp:nexus holdings")).toBeInTheDocument();
    // The summary panel explains why it is a network.
    expect(rtl.getByText("Why this is a network")).toBeInTheDocument();
  });

  it("drills into a customer's ego network when a customer node is clicked", async () => {
    const user = userEvent.setup();
    renderNetwork();
    await rtl.findByText("Network analysis");
    await user.click(rtl.getByText("funnel: Nexus Holdings shared by 3 customers"));
    const alice = await rtl.findByTestId("net-node-cu1");
    await user.click(alice);
    await waitFor(() => expect(api.getCustomerNetwork).toHaveBeenCalledWith("cu1", expect.any(Number)));
  });

  it("deep-links a customer in the summary to its profile via jumpTo", async () => {
    const user = userEvent.setup();
    renderNetwork();
    await rtl.findByText("Network analysis");
    await user.click(rtl.getByText("funnel: Nexus Holdings shared by 3 customers"));
    const summary = (await rtl.findByText("Why this is a network")).closest(".card")!;
    // The "Accounts in this network" list links each customer to its profile;
    // the SVG node text isn't a button role in jsdom, so the link is unambiguous.
    await user.click(within(summary as HTMLElement).getByRole("button", { name: "Bob" }));
    expect(jump.jumpTo).toHaveBeenCalledWith(expect.anything(), "customers", "cu2", expect.objectContaining({ label: "Bob" }));
  });

  it("traces the shortest connection path between two accounts", async () => {
    const user = userEvent.setup();
    renderNetwork();
    await rtl.findByText("Network analysis");
    await user.click(rtl.getByText("funnel: Nexus Holdings shared by 3 customers"));
    await rtl.findByText("Connection path");
    const selects = rtl.getAllByRole("combobox");
    await user.selectOptions(selects[0], "cu1");
    await user.selectOptions(selects[1], "cu2");
    await user.click(rtl.getByRole("button", { name: "Trace path" }));
    await waitFor(() => expect(api.findNetworkPath).toHaveBeenCalledWith("cu1", "cu2"));
    expect(await rtl.findByText(/Connected in 2 hop/)).toBeInTheDocument();
  });

  it("shows an empty state when there are no networks", async () => {
    api.getNetworkOverview.mockResolvedValue({ ...OVERVIEW, networkCount: 0, funnelCount: 0, networks: [] });
    renderNetwork();
    await rtl.findByText("Network analysis");
    expect(
      await rtl.findByText("No linked networks yet — ingest transactions that share counterparties."),
    ).toBeInTheDocument();
  });
});
