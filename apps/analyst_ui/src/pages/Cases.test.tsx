import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Mutable role set so each test can act as analyst or manager.
const h = vi.hoisted(() => ({ roles: ["analyst_l1"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => h.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const SEED_CASE = {
  id: "c1",
  ref: "CASE-0001",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  subjectName: "Demo Watchlist",
  subjectQuery: { name: "Demo Watchlist" },
  screeningRunId: "run-1",
  entityId: "e1",
  entityCaption: "Demo Watchlist Person",
  entitySchema: "Person",
  score: 0.95,
  risk: "high",
  datasets: ["demo_local_blacklist"],
  topics: ["sanction"],
  status: "open",
  assignee: "analyst1",
  openedBy: "analyst1",
  notes: [{ ts: 1700000300000, author: "analyst1", text: "Checked the source documents." }],
  // The decision log renders from the audit events — status changes are never
  // string-encoded "__status__:" pseudo-notes (#105).
  events: [
    { ts: 1700000100000, actor: "analyst1", type: "created", toStatus: "open" },
    { ts: 1700000200000, actor: "manager1", type: "status", fromStatus: "open", toStatus: "in_review" },
    { ts: 1700000300000, actor: "analyst1", type: "note", text: "Checked the source documents." },
  ],
  allowedTargets: ["in_review", "escalated", "confirmed", "cleared"],
};

// Source alert + customer fixtures shared by the mock factory and the readiness
// suite (#266), which re-arms them in beforeEach so a persistent `mockResolvedValue`
// in an earlier block can't leak in an empty alert/customer.
const SEED_ALERT = {
  id: "a9",
  ref: "ALRT-0009",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  source: "screening",
  typology: "sanctions",
  severity: "high",
  score: 0.95,
  customerId: "cust1",
  subjectName: "Demo Watchlist",
  entityId: "e1",
  detail: { txnRefs: ["TX-9001", "TX-9002"] },
  status: "escalated",
  caseId: "c1",
  assignee: "",
  resolvedBy: null,
  resolvedTs: null,
  resolution: null,
};

const SEED_CUSTOMER = {
  id: "cust1",
  ref: "CUST-000042",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  name: "Demo Watchlist",
  schema: "Person",
  nationality: "us",
  branch: "Capital Central",
  birthDate: null,
  risk: "high",
  riskScore: 0.95,
  status: "active",
  screeningRunId: null,
  screenedTs: null,
  createdBy: "analyst1",
  openAlerts: 1,
  events: [],
};

vi.mock("../api", () => ({
  listHistory: vi.fn(async () => []),
  listCases: vi.fn(async () => [SEED_CASE]),
  getAnalytics: vi.fn(async () => ({
    screens: 0,
    totalCandidates: 0,
    openCases: 1,
    highRisk: 0,
    riskDistribution: { high: 0, medium: 0, low: 0 },
    casesByStatus: { open: 1 },
    activity: [],
  })),
  createCase: vi.fn(),
  setCaseStatusApi: vi.fn(),
  addCaseNoteApi: vi.fn(),
  assignCase: vi.fn(async (id: string, assignee: string) => ({ ...SEED_CASE, id, assignee })),
  // Eligible-assignee roster for the manager autocomplete (#297); default empty
  // → free-text fallback. Overridden per-test to exercise the datalist.
  listCaseAssignees: vi.fn(async () => []),
  // The case brief embeds the documents panel (ADR 0014) — stub its loaders.
  listDocuments: vi.fn(async () => []),
  uploadDocument: vi.fn(),
  fetchDocumentBlobUrl: vi.fn(),
  // The page loads alerts once for the case → source-alert back-links.
  listAlerts: vi.fn(async () => [SEED_ALERT]),
  // Customer standing shown on the case via its source alert.
  getCustomer: vi.fn(async () => SEED_CUSTOMER),
  // SAR filing object on a confirmed case (#296) — defaults to "no SAR yet".
  getSar: vi.fn(async () => null),
  createSar: vi.fn(),
  updateSarNarrative: vi.fn(),
  decideSar: vi.fn(),
}));

import i18n from "../i18n";
import { peekJump, setJump } from "../lib/jump";
import { clearTrail } from "../lib/trail";
import { StoreProvider } from "../store";
import { ToastProvider } from "../components/Toast";
import { RouterProvider } from "../router";
import {
  assignCase,
  createSar,
  decideSar,
  getCustomer,
  getSar,
  listAlerts,
  listCaseAssignees,
  listCases,
  listDocuments,
  setCaseStatusApi,
  updateSarNarrative,
} from "../api";
import type { CaseRecord } from "../types";
import { Cases } from "./Cases";

function renderCases() {
  return render(
    <StoreProvider>
      <RouterProvider>
        <Cases />
      </RouterProvider>
    </StoreProvider>,
  );
}

// Undo (#109) is delivered via a real toast, so its tests need a live
// ToastProvider (the other Cases suites no-op toasts and assert the audit log).
function renderCasesWithToast() {
  return render(
    <ToastProvider>
      <StoreProvider>
        <RouterProvider>
          <Cases />
        </RouterProvider>
      </StoreProvider>
    </ToastProvider>,
  );
}

function mockNarrowSplit(matches = true) {
  const mql = {
    matches,
    media: "(max-width: 1180px)",
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };
  vi.stubGlobal("matchMedia", vi.fn(() => mql));
  return mql;
}

describe("Cases — maker/checker gate (server allowedTargets)", () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    h.roles = ["analyst_l1"];
    await i18n.changeLanguage("en");
  });

  it("groups the card worklist by status with safety rollups", async () => {
    const user = userEvent.setup();
    renderCases();
    await rtl.findByText("Source alert");

    const groupControl = rtl.getByRole("group", { name: "Group by" });
    await user.click(within(groupControl).getByRole("button", { name: "Status" }));

    const open = rtl.getByRole("button", { name: /Status · Open/ });
    expect(open).toHaveTextContent("1 row");
    expect(open).toHaveTextContent("High");
    expect(open).toHaveTextContent("1 open case");
    expect(open).toHaveTextContent("1 overdue");
    expect(rtl.getByRole("button", { name: /CASE-0001[\s\S]*Demo Watchlist/ })).toBeInTheDocument();

    await user.click(open);
    expect(open).toHaveAttribute("aria-expanded", "false");
    expect(rtl.queryByRole("button", { name: /CASE-0001[\s\S]*Demo Watchlist/ })).not.toBeInTheDocument();
  });

  it("nests the master/detail split in a flex .fill-host so each pane owns its scroll, not the whole page", async () => {
    // Scroll containment (index.css `.page:has(.fill-shell) > .fill-host` flex
    // column) only works if `.split.fill-shell` is a descendant of the
    // `.fill-host` page wrapper. A bare wrapper leaves the split's flex:1 inert
    // and the long worklist/brief clipped with no scrollbar — guard the contract.
    const { container } = renderCases();
    await rtl.findByText("Source alert");
    const host = container.querySelector(".fill-host");
    expect(host).not.toBeNull();
    expect(host!.querySelector(".split.fill-shell")).not.toBeNull();
  });

  it("disables Confirm/Clear for an analyst", async () => {
    renderCases();
    expect(await rtl.findByRole("button", { name: "Confirm match" })).toBeDisabled();
    expect(rtl.getByRole("button", { name: "Clear" })).toBeDisabled();
    // A non-gated transition stays enabled.
    expect(rtl.getByRole("button", { name: "Escalate" })).toBeEnabled();
  });

  it("enables Confirm for a manager", async () => {
    h.roles = ["manager_l2", "analyst_l1"];
    renderCases();
    expect(await rtl.findByRole("button", { name: "Confirm match" })).toBeEnabled();
  });

  it("opens the case detail in a drawer when the split pane has collapsed", async () => {
    const user = userEvent.setup();
    mockNarrowSplit();
    renderCases();

    await user.click(await rtl.findByRole("button", { name: /CASE-0001[\s\S]*Demo Watchlist/ }));

    const drawer = await rtl.findByRole("dialog", { name: /CASE-0001/ });
    expect(drawer).toBeInTheDocument();
    expect(within(drawer).getAllByText("Demo Watchlist").length).toBeGreaterThan(0);
    expect(within(drawer).getByText("Case age")).toBeInTheDocument();
  });

  it("links the selected case back to its source alert", async () => {
    renderCases();
    // Scope to the detail card body — the breadcrumb lineage (#215) also renders
    // an ALRT-0009 crumb, so an unscoped button query would now be ambiguous.
    const detail = (await rtl.findByText("Source alert")).closest(".card-b") as HTMLElement;
    expect(within(detail).getByRole("button", { name: /ALRT-0009/ })).toBeInTheDocument();
  });

  it("filters the worklist to my cases", async () => {
    renderCases();
    await rtl.findByText("Source alert");
    // SEED_CASE is assigned to analyst1 (the mocked user) — stays visible.
    const user = (await import("@testing-library/user-event")).default.setup();
    await user.click(rtl.getByRole("button", { name: "Mine" }));
    expect(rtl.getAllByText("Demo Watchlist").length).toBeGreaterThan(0);
  });

  it("explains why the case was flagged in plain language", async () => {
    renderCases();
    // topics: ["sanction"] → readable chip, not the raw code (worklist + detail).
    expect((await rtl.findAllByText("Sanctioned")).length).toBeGreaterThan(0);
    expect(rtl.getByText("Why flagged:")).toBeInTheDocument();
    expect(rtl.getByText("1 list(s)")).toBeInTheDocument();
  });

  it("shows the customer behind the case with their standing", async () => {
    renderCases();
    const customerRow = (await rtl.findByText(/CUST-000042/)).closest("dd") as HTMLElement;
    expect(customerRow).toBeInTheDocument();
    expect(within(customerRow).getByText("Active")).toBeInTheDocument();
  });

  // Issue #101 — the worklist card for a high-risk case carries the urgency
  // accent (the card is a div with role="button", so the accent rides the
  // `.case-card` class).
  it("accents the high-risk case card in the worklist", async () => {
    renderCases();
    const card = await rtl.findByRole("button", { name: /CASE-0001[\s\S]*Demo Watchlist/ });
    expect(card).toHaveClass("case-card");
    expect(card).toHaveClass("row-urgent-high");
  });

  // Regression — the worklist card used to be a real <button> with the
  // TopicPills "+N more" <button> nested inside it: an invalid DOM nesting that
  // React flags with a validateDOMNesting console error. The card is now a
  // div[role="button"], so the expander nests legally.
  it("renders the card without nesting a <button> in a <button>", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(listCases).mockResolvedValueOnce([
      { ...SEED_CASE, topics: ["sanction", "role.pep", "crime.fraud"] },
    ] as unknown as CaseRecord[]);
    renderCases();

    const card = await rtl.findByRole("button", { name: /CASE-0001[\s\S]*Demo Watchlist/ });
    expect(card.tagName).toBe("DIV");
    // The "+N more" expander is a real <button> — legal inside a div[role=button].
    expect(within(card).getByRole("button", { name: "+1 more" }).tagName).toBe("BUTTON");

    const nestingWarning = errSpy.mock.calls.find((callArgs) =>
      callArgs.some((a) => /descendant of|validateDOMNesting/i.test(String(a))),
    );
    errSpy.mockRestore();
    expect(nestingWarning).toBeUndefined();
  });

  // Regression — the nested expander did not stop propagation, so clicking
  // "+N more" bubbled to the card and both expanded the pills AND selected the
  // case. It must now expand in place only.
  it("expands a card's topic pills via '+N more' without selecting the case", async () => {
    const user = userEvent.setup();
    vi.mocked(listCases).mockResolvedValueOnce([
      { ...SEED_CASE, id: "cA", ref: "CASE-A", subjectName: "Alpha Subject", topics: ["sanction"] },
      {
        ...SEED_CASE,
        id: "cB",
        ref: "CASE-B",
        subjectName: "Bravo Subject",
        topics: ["sanction", "role.pep", "crime.fraud"],
      },
    ] as unknown as CaseRecord[]);
    renderCases();

    // Select case A so case B starts unselected (aria-pressed=false).
    await user.click(await rtl.findByRole("button", { name: /CASE-A[\s\S]*Alpha Subject/ }));
    const cardB = rtl.getByRole("button", { name: /CASE-B[\s\S]*Bravo Subject/ });
    expect(cardB).toHaveAttribute("aria-pressed", "false");

    // Clicking the card's "+N more" expands the pills in place …
    await user.click(within(cardB).getByRole("button", { name: "+1 more" }));
    expect(within(cardB).getByRole("button", { name: "Show less" })).toBeInTheDocument();
    // … and never selects/opens case B.
    expect(cardB).toHaveAttribute("aria-pressed", "false");
  });

  // Regression (#321 review, P1) — clicking stops propagation, but a *keydown*
  // on the focused "+N more" expander still bubbled to the card's key handler
  // and selected the case. The card now activates on Enter/Space only when the
  // event targets the card itself, so keyboard users don't double-activate.
  it("keyboard-activates the card itself, but '+N more' via Enter only expands", async () => {
    const user = userEvent.setup();
    vi.mocked(listCases).mockResolvedValueOnce([
      { ...SEED_CASE, id: "cA", ref: "CASE-A", subjectName: "Alpha Subject", topics: ["sanction"] },
      {
        ...SEED_CASE,
        id: "cB",
        ref: "CASE-B",
        subjectName: "Bravo Subject",
        topics: ["sanction", "role.pep", "crime.fraud"],
      },
    ] as unknown as CaseRecord[]);
    renderCases();

    // Select case A so case B starts unselected (aria-pressed=false).
    await user.click(await rtl.findByRole("button", { name: /CASE-A[\s\S]*Alpha Subject/ }));
    const cardB = rtl.getByRole("button", { name: /CASE-B[\s\S]*Bravo Subject/ });
    expect(cardB).toHaveAttribute("aria-pressed", "false");

    // Enter on the focused "+N more" expands the pills but must NOT select B.
    const moreBtn = within(cardB).getByRole("button", { name: "+1 more" });
    moreBtn.focus();
    expect(moreBtn).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(within(cardB).getByRole("button", { name: "Show less" })).toBeInTheDocument();
    expect(cardB).toHaveAttribute("aria-pressed", "false");

    // But Enter on the card itself still selects it — the guard only suppresses
    // keydowns that bubbled up from an inner control.
    cardB.focus();
    await user.keyboard("{Enter}");
    expect(cardB).toHaveAttribute("aria-pressed", "true");
  });

  it("links a case back to its original screening run", async () => {
    renderCases();
    await userEvent.click(await rtl.findByRole("button", { name: /View original screening/ }));

    expect(window.location.hash).toBe("#/history");
    expect(peekJump("history")?.id).toBe("run-1");
  });

  it("loads a customer-scoped case list from a casesCustomer jump", async () => {
    setJump("casesCustomer", "cust1", "Demo Watchlist");
    renderCases();

    await rtl.findByText("Customer: Demo Watchlist");
    expect(listCases).toHaveBeenCalledWith({ customerId: "cust1" });
  });

  it("reloads subject text searches through the cases API", async () => {
    renderCases();
    await rtl.findByText("Source alert");

    await userEvent.type(rtl.getByPlaceholderText(/Filter by subject or ref/), "harbor");

    await waitFor(() => {
      expect(listCases).toHaveBeenCalledWith({ q: "harbor" });
    });
  });
});

describe("Cases — assignment + server SLA (#297)", () => {
  // The brief keys ownership/SLA off the selected case; tests swap roles + the
  // case's owner/SLA fields per scenario.
  const mkCase = (over: Record<string, unknown> = {}) =>
    ({ ...SEED_CASE, notes: [], events: [], ...over }) as unknown as CaseRecord;

  beforeEach(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    window.location.hash = "";
    vi.clearAllMocks();
    h.roles = ["analyst_l1"];
    await i18n.changeLanguage("en");
  });

  it("lets an analyst claim a case they already own", async () => {
    vi.mocked(listCases).mockResolvedValueOnce([mkCase()]);
    renderCases();
    await rtl.findByText("Source alert");
    const claim = await rtl.findByRole("button", { name: "Claim" });
    await userEvent.click(claim);
    await waitFor(() => expect(assignCase).toHaveBeenCalledWith("c1", "analyst1", undefined));
  });

  it("shows a permission note for a non-manager on another analyst's case", async () => {
    vi.mocked(listCases).mockResolvedValueOnce([mkCase({ assignee: "analyst2" })]);
    renderCases();
    await rtl.findByText("Source alert");
    expect(rtl.getByText(/a manager can reassign it/i)).toBeInTheDocument();
    expect(rtl.queryByRole("button", { name: "Claim" })).not.toBeInTheDocument();
  });

  it("lets a manager assign to any analyst username", async () => {
    h.roles = ["manager_l2", "analyst_l1"];
    vi.mocked(listCases).mockResolvedValueOnce([mkCase()]);
    renderCases();
    await rtl.findByText("Source alert");
    const input = rtl.getByLabelText("Assign to analyst");
    await userEvent.type(input, "analyst7");
    await userEvent.click(rtl.getByRole("button", { name: "Assign" }));
    // No handoff note typed → the third arg is undefined.
    await waitFor(() => expect(assignCase).toHaveBeenCalledWith("c1", "analyst7", undefined));
  });

  it("offers an autocomplete of eligible assignees and passes a handoff note (#297)", async () => {
    h.roles = ["manager_l2", "analyst_l1"];
    vi.mocked(listCases).mockResolvedValueOnce([mkCase()]);
    vi.mocked(listCaseAssignees).mockResolvedValueOnce([
      { username: "analyst7", displayName: "Avery Nguyen", roles: ["analyst_l1"] },
      { username: "manager3", displayName: "Morgan Diaz", roles: ["manager_l2"] },
    ]);
    renderCases();
    await rtl.findByText("Source alert");
    // The roster was fetched for the manager and surfaced as datalist options.
    await waitFor(() => expect(listCaseAssignees).toHaveBeenCalled());
    const input = rtl.getByLabelText("Assign to analyst");
    await waitFor(() => expect(input).toHaveAttribute("list"));
    const listId = input.getAttribute("list")!;
    const options = Array.from(document.querySelectorAll(`#${listId} option`)).map((o) =>
      (o as HTMLOptionElement).value,
    );
    expect(options).toEqual(["analyst7", "manager3"]);
    // Typing an assignee reveals the handoff-note field; the note rides along.
    await userEvent.type(input, "analyst7");
    const note = rtl.getByLabelText("Handoff note");
    await userEvent.type(note, "Please review the June wires");
    await userEvent.click(rtl.getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(assignCase).toHaveBeenCalledWith("c1", "analyst7", "Please review the June wires"),
    );
  });

  it("does not fetch the assignee roster for a non-manager (analysts only claim)", async () => {
    vi.mocked(listCases).mockResolvedValueOnce([mkCase()]);
    renderCases();
    await rtl.findByText("Source alert");
    expect(listCaseAssignees).not.toHaveBeenCalled();
  });

  it("clears a half-typed assignee + handoff note when the shown case changes (no cross-case bleed)", async () => {
    h.roles = ["manager_l2", "analyst_l1"];
    const caseA = mkCase({ id: "cA", ref: "CASE-A", subjectName: "Alpha Subject", entityId: "eA" });
    const caseB = mkCase({ id: "cB", ref: "CASE-B", subjectName: "Bravo Subject", entityId: "eB" });
    vi.mocked(listCases).mockResolvedValueOnce([caseA, caseB]);
    renderCases();
    await rtl.findByText("Source alert");

    // Select case A and start an assignment (type an assignee + handoff note),
    // but DON'T click Assign.
    await userEvent.click(await rtl.findByRole("button", { name: /Alpha Subject/ }));
    await userEvent.type(rtl.getByLabelText("Assign to analyst"), "analyst7");
    await userEvent.type(rtl.getByLabelText("Handoff note"), "Alpha-only context");

    // Switch to case B without assigning — the fields must reset, so the stale
    // note can't be written to case B's decision log.
    await userEvent.click(rtl.getByRole("button", { name: /Bravo Subject/ }));
    expect(rtl.getByLabelText("Assign to analyst")).toHaveValue("");
    // The note textarea is gated on a typed assignee, so it disappears once reset.
    expect(rtl.queryByLabelText("Handoff note")).not.toBeInTheDocument();
  });

  it("renders the server-owned SLA tier and overdue flag", async () => {
    vi.mocked(listCases).mockResolvedValueOnce([
      mkCase({
        slaTier: "high",
        slaDueTs: SEED_CASE.createdTs + 48 * 3_600_000,
        overdue: true,
      }),
    ]);
    renderCases();
    await rtl.findByText("Source alert");
    expect(rtl.getByText("SLA tier")).toBeInTheDocument();
    expect(rtl.getByText("High · 48h")).toBeInTheDocument();
    // Overdue pill renders for an active, late case.
    expect(rtl.getAllByText("Overdue").length).toBeGreaterThan(0);
  });

  it("'Mine' is owner-based: a case reassigned away from me leaves my queue", async () => {
    // Two cases: one I still own, and one I opened but that's now owned by
    // another analyst. "Mine" is owner-based, so the reassigned case must NOT
    // show under Mine; "Opened by me" is the separate history affordance that
    // still includes it (the two were conflated before — #297 review).
    const reassigned = mkCase({
      id: "c-reassigned",
      ref: "CASE-0007",
      subjectName: "Reassigned Subject",
      entityCaption: "Reassigned Subject",
      entityId: "e-reassigned",
      assignee: "analyst2", // owned by someone else now
      openedBy: "analyst1", // but I opened it
    });
    const mineOwned = mkCase({
      id: "c-mine",
      ref: "CASE-0008",
      subjectName: "Still Mine",
      entityCaption: "Still Mine",
      entityId: "e-mine",
      assignee: "analyst1",
      openedBy: "analyst2",
    });
    vi.mocked(listCases).mockResolvedValueOnce([reassigned, mineOwned]);
    const user = userEvent.setup();
    renderCases();

    // "All" lists both cards in the worklist.
    await rtl.findByRole("button", { name: /CASE-0007[\s\S]*Reassigned Subject/ });
    rtl.getByRole("button", { name: /CASE-0008[\s\S]*Still Mine/ });

    // "Mine" (owner-based) keeps the case I own, drops the one reassigned away.
    await user.click(rtl.getByRole("button", { name: "Mine" }));
    expect(rtl.getByRole("button", { name: /CASE-0008[\s\S]*Still Mine/ })).toBeInTheDocument();
    expect(
      rtl.queryByRole("button", { name: /CASE-0007[\s\S]*Reassigned Subject/ }),
    ).not.toBeInTheDocument();

    // "Opened by me" is the separate affordance: it shows the case I opened
    // (now owned by another) and hides the one merely assigned to me.
    await user.click(rtl.getByRole("button", { name: "Opened by me" }));
    expect(
      rtl.getByRole("button", { name: /CASE-0007[\s\S]*Reassigned Subject/ }),
    ).toBeInTheDocument();
    expect(
      rtl.queryByRole("button", { name: /CASE-0008[\s\S]*Still Mine/ }),
    ).not.toBeInTheDocument();
  });
});

describe("Cases — investigation brief, queues, case file (#105)", () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    window.location.hash = "";
    vi.clearAllMocks();
    h.roles = ["analyst_l1"];
    await i18n.changeLanguage("en");
  });

  it("looks up the source alert per case instead of fetching the whole inbox", async () => {
    renderCases();
    await rtl.findByText("Source alert");
    expect(listAlerts).toHaveBeenCalledWith({ caseId: "c1", status: "all" });
    // Every alert call this page makes is case-scoped — no listAlerts({status:"all"}).
    for (const call of vi.mocked(listAlerts).mock.calls) {
      expect(call[0]).toHaveProperty("caseId");
    }
  });

  it("exposes the source transactions as chips that mark the txn row", async () => {
    renderCases();
    await userEvent.click(await rtl.findByRole("button", { name: "TX-9001" }));
    expect(window.location.hash).toBe("#/transactions");
    expect(peekJump("transactions")?.id).toBe("TX-9001");
  });

  it("shows ownership and SLA age in the brief", async () => {
    renderCases();
    await rtl.findByText("Source alert");
    expect(rtl.getByText("Case age")).toBeInTheDocument();
    expect(rtl.getByText("Opened by")).toBeInTheDocument();
  });

  it("labels case risk as server-threshold derived (#131)", async () => {
    renderCases();
    expect(await rtl.findByText(/Case risk uses gateway server thresholds/)).toBeInTheDocument();
    expect(rtl.getAllByText("Server thresholds").length).toBeGreaterThan(0);
  });

  it("renders the brief when the case has no source alert", async () => {
    vi.mocked(listAlerts).mockResolvedValueOnce([]);
    renderCases();
    expect(await rtl.findByText("Why flagged:")).toBeInTheDocument();
    await waitFor(() => expect(listAlerts).toHaveBeenCalledWith({ caseId: "c1", status: "all" }));
    await userEvent.click(rtl.getByRole("button", { name: "Find customer" }));
    expect(window.location.hash).toBe("#/customers?q=Demo+Watchlist");
    expect(rtl.queryByText("Source alert")).not.toBeInTheDocument();
    expect(rtl.queryByText("Source transactions")).not.toBeInTheDocument();
  });

  it("groups the All worklist into status queues with counts", async () => {
    const recent = Date.now() - 60_000;
    const mk = (over: Record<string, unknown>) =>
      ({ ...SEED_CASE, notes: [], events: [], ...over }) as unknown as CaseRecord;
    vi.mocked(listCases).mockResolvedValueOnce([
      mk({}), // open since 2023 → Overdue
      mk({ id: "c2", ref: "CASE-0002", createdTs: recent, updatedTs: recent, assignee: "" }),
      mk({ id: "c3", ref: "CASE-0003", createdTs: recent, updatedTs: recent, status: "escalated" }),
      mk({ id: "c4", ref: "CASE-0004", createdTs: recent, updatedTs: recent, status: "in_review" }),
      mk({ id: "c5", ref: "CASE-0005", createdTs: recent, updatedTs: recent, status: "cleared" }),
    ]);
    renderCases();
    expect(await rtl.findByText("Overdue (1)")).toBeInTheDocument();
    expect(rtl.getByText("Unassigned (1)")).toBeInTheDocument();
    expect(rtl.getByText("Awaiting manager (1)")).toBeInTheDocument();
    expect(rtl.getByText("Ready for disposition (1)")).toBeInTheDocument();
    expect(rtl.getByText("Recently updated (1)")).toBeInTheDocument();
    // An explicit status filter drops the grouping for a flat list. The status
    // tabs now carry per-status counts (#103), so match by prefix.
    const statusGroup = rtl.getByRole("group", { name: "Status" });
    await userEvent.click(within(statusGroup).getByRole("button", { name: /^Escalated/ }));
    expect(rtl.queryByText("Awaiting manager (1)")).not.toBeInTheDocument();
    expect(rtl.getAllByText("CASE-0003").length).toBeGreaterThan(0);
  });

  it("honors the active status deep link for open, in-review, and escalated cases", async () => {
    const recent = Date.now();
    const mk = (over: Record<string, unknown>) =>
      ({ ...SEED_CASE, notes: [], events: [], createdTs: recent, updatedTs: recent, ...over }) as unknown as CaseRecord;
    vi.mocked(listCases).mockResolvedValueOnce([
      mk({ id: "c-open", ref: "CASE-OPEN", status: "open", subjectName: "Active Open" }),
      mk({ id: "c-review", ref: "CASE-REVIEW", status: "in_review", subjectName: "Active Review" }),
      mk({ id: "c-escalated", ref: "CASE-ESC", status: "escalated", subjectName: "Active Escalated" }),
      mk({ id: "c-confirmed", ref: "CASE-CONF", status: "confirmed", subjectName: "Closed Confirmed" }),
    ]);
    window.location.hash = "#/cases?status=active";

    renderCases();

    expect((await rtl.findAllByText("CASE-OPEN")).length).toBeGreaterThan(0);
    expect(rtl.getByText("CASE-REVIEW")).toBeInTheDocument();
    expect(rtl.getByText("CASE-ESC")).toBeInTheDocument();
    expect(rtl.queryByText("CASE-CONF")).not.toBeInTheDocument();
    const statusControl = rtl.getByRole("group", { name: "Status" });
    // Status tabs carry per-status counts (#103); match the "Active" tab by prefix.
    expect(within(statusControl).getByRole("button", { name: /^Active/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("renders the decision log from audit events, not encoded notes", async () => {
    renderCases();
    await rtl.findByText("Source alert");
    expect(rtl.getByText("Status changed to In review")).toBeInTheDocument();
    expect(rtl.getByText("Checked the source documents.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("__status__");
  });

  it("prints a case file with brief, status history and decision log", async () => {
    let printed = "";
    window.print = vi.fn(() => {
      printed = document.body.querySelector(".case-file")?.textContent ?? "";
    });
    renderCases();
    await rtl.findByText("Source alert");
    await userEvent.click(rtl.getByRole("button", { name: "Export case file" }));
    expect(window.print).toHaveBeenCalled();
    expect(printed).toContain("Case file — CASE-0001");
    expect(printed).toContain("Status history");
    expect(printed).toContain("Checked the source documents.");
    expect(printed).toContain("TX-9001");
  });
});

// Issue #215 — the breadcrumb can show a data-derived ownership lineage
// (customer › alert › case) for the selected case, reconstructed from its
// source alert + customer rather than the path the analyst walked to get here.
describe("Cases — relationship lineage (#215)", () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    window.location.hash = "";
    vi.clearAllMocks();
    clearTrail(); // cold landing — no walked path
    h.roles = ["analyst_l1"];
    await i18n.changeLanguage("en");
  });

  it("derives a customer › alert › case lineage for the selected case on a cold landing", async () => {
    renderCases();

    // The source alert + customer resolve via the mocked API; the breadcrumb
    // then derives the ownership chain even though no path was walked here.
    const nav = await rtl.findByRole("navigation", { name: "Breadcrumb" });
    expect(await within(nav).findByRole("button", { name: "ALRT-0009" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "Demo Watchlist" })).toBeInTheDocument();
    const leaf = within(nav).getByText("CASE-0001");
    expect(leaf).toHaveAttribute("aria-current", "page");
    // A cold landing has no Path view, so no toggle is offered.
    expect(rtl.queryByRole("group", { name: "Trail view" })).toBeNull();
  });

  it("does not derive a lineage for a case with no source alert", async () => {
    vi.mocked(listAlerts).mockResolvedValue([]);
    renderCases();

    // The brief still renders, but with no upstream alert there is no ownership
    // chain to show and (cold landing) no walked path either → no breadcrumb.
    expect(await rtl.findByText("Why flagged:")).toBeInTheDocument();
    await waitFor(() => expect(listAlerts).toHaveBeenCalledWith({ caseId: "c1", status: "all" }));
    expect(rtl.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });
});

// Issue #109 — a status change offers an Undo, but only when the *server's*
// new state-machine actually allows the reverse transition. Never a faked
// inverse, and never beyond the maker/checker gate.
describe("Cases — status change Undo (#109)", () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    window.location.hash = "";
    vi.clearAllMocks();
    h.roles = ["manager_l2", "analyst_l1"]; // can drive every transition
    await i18n.changeLanguage("en");
    vi.mocked(listCases).mockResolvedValue([SEED_CASE as unknown as CaseRecord]);
  });

  it("offers Undo when the server allows the reverse transition, and reverts on click", async () => {
    const user = userEvent.setup();
    // SEED_CASE is "open"; escalating returns a state whose allowedTargets
    // include "open" → the reverse is legal, so Undo is offered.
    vi.mocked(setCaseStatusApi)
      .mockResolvedValueOnce({
        ...SEED_CASE,
        status: "escalated",
        allowedTargets: ["open", "confirmed", "cleared"],
      } as unknown as CaseRecord)
      .mockResolvedValueOnce({
        ...SEED_CASE,
        status: "open",
        allowedTargets: ["in_review", "escalated"],
      } as unknown as CaseRecord);

    renderCasesWithToast();
    await user.click(await rtl.findByRole("button", { name: "Escalate" }));
    await waitFor(() => expect(setCaseStatusApi).toHaveBeenCalledWith("c1", "escalated"));

    // The success toast carries an Undo action (the reverse → "open" is legal).
    const undo = await rtl.findByRole("button", { name: "Undo" });

    await user.click(undo);
    // Undo calls the API back to the original status, and confirms the revert.
    await waitFor(() => expect(setCaseStatusApi).toHaveBeenLastCalledWith("c1", "open"));
  });

  it("hides Undo when the server's new state cannot transition back", async () => {
    const user = userEvent.setup();
    // Escalating returns a state whose allowedTargets do NOT include "open" →
    // there is no legal reverse, so no Undo is shown (never fake an inverse).
    vi.mocked(setCaseStatusApi).mockResolvedValueOnce({
      ...SEED_CASE,
      status: "escalated",
      allowedTargets: ["confirmed", "cleared"],
    } as unknown as CaseRecord);

    renderCasesWithToast();
    await user.click(await rtl.findByRole("button", { name: "Escalate" }));
    await waitFor(() => expect(setCaseStatusApi).toHaveBeenCalledWith("c1", "escalated"));

    // No Undo is ever offered, since the new state cannot transition back to
    // "open" (the inverse is never faked). Give any toast a tick to mount.
    await new Promise((r) => setTimeout(r, 50));
    expect(rtl.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    // And a second escalate must not have happened off the back of a phantom Undo.
    expect(setCaseStatusApi).toHaveBeenCalledTimes(1);
  });
});

// Issue #266 (W1) — the case brief leads with a Decision-Readiness panel:
// a badge + checklist + recommended next action computed from existing data
// (case documents, customer standing, source-alert status, rationale note).
// The disposition controls stay server-gated — readiness never hard-disables.
describe("Cases — decision-readiness panel (#266)", () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    window.location.hash = "";
    vi.clearAllMocks();
    h.roles = ["manager_l2", "analyst_l1"]; // a manager so disposition targets are offered
    await i18n.changeLanguage("en");
    // Re-arm fixtures explicitly: an earlier block sets a persistent
    // listAlerts/getCustomer `mockResolvedValue` that `clearAllMocks` does NOT
    // reset, so without this the source alert / customer would leak in empty.
    vi.mocked(listCases).mockResolvedValue([SEED_CASE as unknown as CaseRecord]);
    vi.mocked(listDocuments).mockResolvedValue([]); // no KYC docs by default
    vi.mocked(listAlerts).mockResolvedValue([SEED_ALERT as never]);
    vi.mocked(getCustomer).mockResolvedValue(SEED_CUSTOMER as never);
  });

  // A passing KYC fixture: all three required document types present.
  const fullDocs = [
    { docType: "passport" },
    { docType: "id" },
    { docType: "proof_of_address" },
  ].map((d, i) => ({
    id: `d${i}`,
    ownerType: "case",
    ownerId: "c1",
    docType: d.docType,
    filename: `${d.docType}.pdf`,
    contentType: "application/pdf",
    sizeBytes: 1000,
    uploadedBy: "analyst1",
    uploadedTs: 1700000000000,
  }));

  it("renders the readiness badge, checklist and recommended action", async () => {
    renderCases();
    await rtl.findByText("Source alert");

    // Scope to the "Decision readiness" card — the DocumentsPanel below shares
    // the "Passport" doc-type label, so unscoped text queries are ambiguous.
    const title = await rtl.findByText("Decision readiness");
    const card = title.parentElement as HTMLElement;
    expect(within(card).getByText("Customer onboarded")).toBeInTheDocument();
    expect(within(card).getByText("Source alert reviewed")).toBeInTheDocument();
    // Required KYC document rows surface (passport / ID / proof of address).
    expect(within(card).getByText("Passport")).toBeInTheDocument();
    expect(within(card).getByText("ID document")).toBeInTheDocument();
    expect(within(card).getByText("Proof of address")).toBeInTheDocument();
    // The recommended next-action line renders.
    expect(within(card).getByText("Recommended next action:")).toBeInTheDocument();
  });

  it("blocks when a required document is missing, without disabling disposition", async () => {
    // No documents → the three KYC rows are missing → readiness is blocked.
    vi.mocked(listDocuments).mockResolvedValue([]);
    renderCases();
    await rtl.findByText("Decision readiness");

    // The header badge reads Blocked, missing rows are tagged, and a
    // non-blocking note appears by the disposition controls.
    expect(await rtl.findByText("Blocked")).toBeInTheDocument();
    expect(rtl.getAllByText("Missing").length).toBeGreaterThanOrEqual(3);
    expect(
      rtl.getByText("Resolve the blockers above before confirming or clearing."),
    ).toBeInTheDocument();
    expect(rtl.getByText("Resolve the missing evidence before deciding.")).toBeInTheDocument();
    // The server stays the enforcer: a manager's Confirm button is NOT disabled
    // just because readiness is blocked.
    expect(rtl.getByRole("button", { name: "Confirm match" })).toBeEnabled();
  });

  it("reads ready when documents, screening and a rationale note are all present", async () => {
    vi.mocked(listDocuments).mockResolvedValue(fullDocs as never);
    // A customer with a recent screening timestamp keeps screening "current".
    vi.mocked(getCustomer).mockResolvedValue({
      id: "cust1",
      ref: "CUST-000042",
      createdTs: 1700000000000,
      updatedTs: 1700000000000,
      name: "Demo Watchlist",
      schema: "Person",
      nationality: "us",
      branch: "Capital Central",
      birthDate: null,
      idNumber: null,
      passportNumber: null,
      registrationNumber: null,
      address: null,
      risk: "high",
      riskScore: 0.95,
      status: "active",
      screeningRunId: "run-1",
      screenedTs: Date.now() - 86_400_000, // screened yesterday → current
      createdBy: "analyst1",
      openAlerts: 1,
      events: [],
    } as never);

    renderCases();
    await rtl.findByText("Decision readiness");

    // SEED_CASE has a note event + active customer + escalated alert + fresh
    // screening + all docs → Ready, and no disposition-blocked note.
    expect(await rtl.findByText("Ready")).toBeInTheDocument();
    expect(
      rtl.queryByText("Resolve the blockers above before confirming or clearing."),
    ).not.toBeInTheDocument();
  });
});

// Issue #296 — a confirmed case grows a SAR/STR section: the analyst drafts a
// narrative from the case evidence, sees the SLA-coloured filing deadline, and
// (manager-gated) files with a reference or records a no-file with a rationale.
describe("Cases — SAR/STR filing section (#296)", () => {
  const CONFIRMED_CASE = {
    ...SEED_CASE,
    status: "confirmed",
    allowedTargets: ["open"],
  };

  const DRAFT_SAR = {
    id: "sar1",
    caseId: "c1",
    status: "draft",
    createdTs: 1700000000000,
    updatedTs: 1700000000000,
    narrative: "This report concerns Demo Watchlist, the subject of case CASE-0001.",
    filingDueTs: Date.now() + 5 * 24 * 3600 * 1000, // due in ~5 days → amber
    decision: null,
    filedTs: null,
    filedRef: null,
    rationale: null,
    actor: null,
  };

  beforeEach(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    window.location.hash = "";
    vi.clearAllMocks();
    h.roles = ["manager_l2", "analyst_l1"];
    await i18n.changeLanguage("en");
    vi.mocked(listCases).mockResolvedValue([CONFIRMED_CASE as unknown as CaseRecord]);
    vi.mocked(listAlerts).mockResolvedValue([SEED_ALERT as never]);
    vi.mocked(getCustomer).mockResolvedValue(SEED_CUSTOMER as never);
    vi.mocked(listDocuments).mockResolvedValue([]);
  });

  it("does not render the SAR section for a non-confirmed case", async () => {
    vi.mocked(listCases).mockResolvedValue([SEED_CASE as unknown as CaseRecord]);
    vi.mocked(getSar).mockResolvedValue(null);
    renderCasesWithToast();
    await rtl.findByText("Source alert");
    expect(rtl.queryByText("Suspicious Activity Report (SAR)")).not.toBeInTheDocument();
  });

  it("offers a Start SAR draft action on a confirmed case with no SAR yet", async () => {
    vi.mocked(getSar).mockResolvedValue(null);
    vi.mocked(createSar).mockResolvedValue(DRAFT_SAR as never);
    const user = userEvent.setup();
    renderCasesWithToast();

    const start = await rtl.findByRole("button", { name: "Start SAR draft" });
    await user.click(start);
    await waitFor(() => expect(createSar).toHaveBeenCalledWith("c1"));
    // The drafted narrative renders in the editable textarea, with the deadline.
    expect(await rtl.findByLabelText("Narrative")).toHaveValue(DRAFT_SAR.narrative);
    expect(rtl.getByTestId("sar-deadline")).toHaveTextContent(/Due in 5 days/);
  });

  it("files a SAR with a regulator reference (manager)", async () => {
    vi.mocked(getSar).mockResolvedValue(DRAFT_SAR as never);
    vi.mocked(decideSar).mockResolvedValue({
      ...DRAFT_SAR,
      status: "filed",
      decision: "file",
      filedRef: "FIU-2026-001",
      filedTs: Date.now(),
      actor: "analyst1",
    } as never);
    const user = userEvent.setup();
    renderCasesWithToast();

    await user.click(await rtl.findByRole("button", { name: "File SAR" }));
    await user.type(rtl.getByLabelText("Regulator reference"), "FIU-2026-001");
    // The confirm button is the primary "File SAR" inside the reveal.
    const fileButtons = rtl.getAllByRole("button", { name: "File SAR" });
    await user.click(fileButtons[fileButtons.length - 1]);

    await waitFor(() =>
      expect(decideSar).toHaveBeenCalledWith("c1", { decision: "file", filedRef: "FIU-2026-001" }),
    );
    expect(await rtl.findByText(/FIU-2026-001/)).toBeInTheDocument();
  });

  it("requires a rationale to record a no-file", async () => {
    vi.mocked(getSar).mockResolvedValue(DRAFT_SAR as never);
    vi.mocked(decideSar).mockResolvedValue({
      ...DRAFT_SAR,
      status: "no_file",
      decision: "no_file",
      rationale: "Homonym — false positive.",
      filedTs: Date.now(),
      actor: "analyst1",
    } as never);
    const user = userEvent.setup();
    renderCasesWithToast();

    await user.click(await rtl.findByRole("button", { name: "No-file" }));
    // The confirm button (inside the reveal) is disabled until a rationale is typed.
    const noFileButtons = rtl.getAllByRole("button", { name: "No-file" });
    const submit = noFileButtons[noFileButtons.length - 1];
    expect(submit).toBeDisabled();

    await user.type(rtl.getByLabelText(/No-file rationale/), "Homonym — false positive.");
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() =>
      expect(decideSar).toHaveBeenCalledWith("c1", {
        decision: "no_file",
        rationale: "Homonym — false positive.",
      }),
    );
  });

  it("disables file / no-file for a non-manager", async () => {
    h.roles = ["analyst_l1"];
    vi.mocked(getSar).mockResolvedValue(DRAFT_SAR as never);
    renderCasesWithToast();
    expect(await rtl.findByRole("button", { name: "File SAR" })).toBeDisabled();
    expect(rtl.getByRole("button", { name: "No-file" })).toBeDisabled();
  });

  it("shows the decision read-only once the SAR is filed", async () => {
    vi.mocked(getSar).mockResolvedValue({
      ...DRAFT_SAR,
      status: "filed",
      decision: "file",
      filedRef: "FIU-2026-001",
      filedTs: Date.now(),
      actor: "manager1",
    } as never);
    renderCasesWithToast();

    // "Filed" renders for both the status pill and the decision label.
    expect((await rtl.findAllByText("Filed")).length).toBeGreaterThanOrEqual(1);
    expect(rtl.getByText(/FIU-2026-001/)).toBeInTheDocument();
    // No file/no-file action buttons once decided.
    expect(rtl.queryByRole("button", { name: "File SAR" })).not.toBeInTheDocument();
    // The narrative textarea is read-only.
    expect(rtl.getByLabelText("Narrative")).toHaveAttribute("readonly");
  });

  it("blocks filing while the narrative has unsaved edits (no silent loss)", async () => {
    // Regression for the review P1: a manager edits the narrative in the
    // textarea, then clicks File without Save — the backend must never file the
    // OLD saved narrative. The terminal decision is blocked until the draft is
    // saved.
    vi.mocked(getSar).mockResolvedValue(DRAFT_SAR as never);
    const user = userEvent.setup();
    renderCasesWithToast();

    // File/No-file are enabled while the narrative matches the saved draft.
    const fileBtn = await rtl.findByRole("button", { name: "File SAR" });
    const noFileBtn = rtl.getByRole("button", { name: "No-file" });
    expect(fileBtn).toBeEnabled();
    expect(noFileBtn).toBeEnabled();

    // Edit the narrative WITHOUT saving.
    const textarea = rtl.getByLabelText("Narrative");
    await user.type(textarea, " Additional damning detail typed at the last moment.");

    // The terminal-decision buttons are now disabled, with a save-first hint.
    expect(fileBtn).toBeDisabled();
    expect(noFileBtn).toBeDisabled();
    expect(
      await rtl.findByTestId("sar-unsaved-warning"),
    ).toHaveTextContent(/Save the narrative before filing/i);

    // The decision was never submitted with the stale (old) narrative.
    expect(decideSar).not.toHaveBeenCalled();
  });

  it("re-enables filing once the edited narrative is saved", async () => {
    vi.mocked(getSar).mockResolvedValue(DRAFT_SAR as never);
    const edited = `${DRAFT_SAR.narrative} Saved addition.`;
    vi.mocked(updateSarNarrative).mockResolvedValue({
      ...DRAFT_SAR,
      narrative: edited,
    } as never);
    const user = userEvent.setup();
    renderCasesWithToast();

    const fileBtn = await rtl.findByRole("button", { name: "File SAR" });
    await user.type(rtl.getByLabelText("Narrative"), " Saved addition.");
    expect(fileBtn).toBeDisabled();

    // Save the narrative first; the server now holds the edited text.
    await user.click(rtl.getByRole("button", { name: "Save narrative" }));
    await waitFor(() =>
      expect(updateSarNarrative).toHaveBeenCalledWith("c1", edited),
    );

    // With the draft saved (server narrative === editor), filing is allowed again.
    await waitFor(() => expect(fileBtn).toBeEnabled());
  });
});
