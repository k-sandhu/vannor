import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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
  // admin surface under test
  listUsers: vi.fn(),
  createUser: vi.fn(),
  setUserEnabled: vi.fn(),
  setUserRoles: vi.fn(),
  listAdminEvents: vi.fn(),
  ingestTransactions: vi.fn(),
  // store dependencies (for the App-shell nav test)
  listHistory: vi.fn(async () => []),
  listCases: vi.fn(async () => []),
  listAlerts: vi.fn(async () => []),
  listCustomers: vi.fn(async () => []),
  getAnalytics: vi.fn(async () => ({
    screens: 0,
    totalCandidates: 0,
    openCases: 0,
    highRisk: 0,
    riskDistribution: { high: 0, medium: 0, low: 0 },
    casesByStatus: {},
    activity: [],
  })),
}));
vi.mock("../api", () => api);

import i18n from "../i18n";
import App from "../App";
import { ToastProvider } from "../components/Toast";
import { peekJump } from "../lib/jump";
import { RouterProvider } from "../router";
import { Integration } from "./Integration";
import { Users } from "./Users";

const ANALYST = {
  id: "u1",
  username: "analyst1",
  email: "analyst1@demo-aml.local",
  firstName: "Aisha",
  lastName: "Analyst",
  enabled: true,
  roles: ["analyst_l1"],
  createdTs: 1_700_000_000_000,
};

const ME = {
  id: "u9",
  username: "admin1",
  email: "admin1@demo-aml.local",
  firstName: "Amal",
  lastName: "Admin",
  enabled: true,
  roles: ["admin"],
  createdTs: 1_700_000_000_000,
};

function renderUsers() {
  return render(
    <ToastProvider>
      <Users />
    </ToastProvider>,
  );
}

beforeEach(async () => {
  h.roles = ["admin"];
  await i18n.changeLanguage("en");
  localStorage.clear();
  window.location.hash = "";
  [api.listUsers, api.createUser, api.setUserEnabled, api.setUserRoles, api.listAdminEvents].forEach(
    (fn) => fn.mockReset(),
  );
  api.ingestTransactions.mockReset();
  api.listUsers.mockResolvedValue([ANALYST, ME]);
  api.listAdminEvents.mockResolvedValue([]);
  api.ingestTransactions.mockResolvedValue({
    batchId: "batch1",
    received: 1,
    stored: 1,
    duplicates: 0,
    unmatched: 0,
    alertsCreated: 1,
    alerts: [
      {
        id: "a1",
        ref: "ALRT-0001",
        createdTs: 1_700_000_000_000,
        updatedTs: 1_700_000_000_000,
        source: "monitoring",
        typology: "structuring",
        severity: "high",
        score: 0.88,
        customerId: "c1",
        subjectName: "Acme Trading",
        entityId: null,
        detail: { txnRefs: ["TX-1001"] },
        status: "new",
        caseId: null,
        assignee: "",
        resolvedBy: null,
        resolvedTs: null,
        resolution: null,
      },
    ],
  });
});

function renderIntegration() {
  return render(
    <ToastProvider>
      <RouterProvider>
        <Integration />
      </RouterProvider>
    </ToastProvider>,
  );
}

describe("Users & roles (admin)", () => {
  it("lists realm users with roles and status", async () => {
    const { container } = renderUsers();
    expect(await rtl.findByText("analyst1")).toBeInTheDocument();
    expect(rtl.getByText("Analyst (L1)")).toBeInTheDocument();
    expect(rtl.getAllByText("Active").length).toBe(2);
    expect(container.querySelector(".responsive-main-aside")).toBeInTheDocument();
    expect(container.querySelector(".tbl")?.closest(".tbl-wrap")).toBeInTheDocument();
  });

  it("gates the page for non-admins (no API calls made)", async () => {
    h.roles = ["analyst_l1"];
    renderUsers();
    expect(
      await rtl.findByText("This screen requires the administrator role."),
    ).toBeInTheDocument();
    expect(api.listUsers).not.toHaveBeenCalled();
  });

  it("onboards a user with a temporary password and roles", async () => {
    api.createUser.mockResolvedValue({ ...ANALYST, id: "u2", username: "analyst9" });
    renderUsers();
    await rtl.findByText("analyst1");

    fireEvent.click(rtl.getByRole("button", { name: /Onboard user/ }));
    const dialog = rtl.getByRole("dialog", { name: "Onboard a user" });
    expect(dialog).toBeInTheDocument();

    fireEvent.change(rtl.getByLabelText("User"), { target: { value: "analyst9" } });
    fireEvent.change(rtl.getByLabelText(/Temporary password/), {
      target: { value: "S3cret-temp" },
    });
    // analyst_l1 is pre-checked; add manager.
    fireEvent.click(rtl.getByRole("checkbox", { name: "Manager (L2)" }));
    fireEvent.click(rtl.getAllByRole("button", { name: /Onboard user/ })[1]);

    await waitFor(() => expect(api.createUser).toHaveBeenCalled());
    expect(api.createUser.mock.calls[0][0]).toMatchObject({
      username: "analyst9",
      temporaryPassword: "S3cret-temp",
      roles: ["analyst_l1", "manager_l2"],
    });
  });

  it("disables a user after confirming in-app — but never offers disable on yourself", async () => {
    api.setUserEnabled.mockResolvedValue({ ...ANALYST, enabled: false });
    renderUsers();
    await rtl.findByText("analyst1");

    // Exactly one Disable button: analyst1's row (admin1 is the signed-in user).
    const disableButtons = rtl.getAllByRole("button", { name: "Disable" });
    expect(disableButtons.length).toBe(1);
    fireEvent.click(disableButtons[0]);

    // Themed confirm dialog, not native window.confirm.
    const dialog = await rtl.findByRole("dialog");
    expect(api.setUserEnabled).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable" }));

    await waitFor(() => expect(api.setUserEnabled).toHaveBeenCalledWith("u1", false));
  });

  it("keeps a user enabled when the disable confirm is cancelled", async () => {
    renderUsers();
    await rtl.findByText("analyst1");

    fireEvent.click(rtl.getByRole("button", { name: "Disable" }));
    const dialog = await rtl.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(rtl.queryByRole("dialog")).toBeNull());
    expect(api.setUserEnabled).not.toHaveBeenCalled();
  });

  it("edits roles through the drawer", async () => {
    api.setUserRoles.mockResolvedValue({ ...ANALYST, roles: ["analyst_l1", "auditor"] });
    renderUsers();
    await rtl.findByText("analyst1");

    fireEvent.click(rtl.getAllByRole("button", { name: "Edit roles" })[0]);
    expect(rtl.getByRole("dialog", { name: "Roles for analyst1" })).toBeInTheDocument();
    fireEvent.click(rtl.getByRole("checkbox", { name: "Auditor" }));
    fireEvent.click(rtl.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(api.setUserRoles).toHaveBeenCalledWith("u1", ["analyst_l1", "auditor"]),
    );
  });
});

describe("Data integration", () => {
  it("documents the feed endpoints, token flow and OpenAPI link for an admin", () => {
    const { container } = renderIntegration();
    expect(rtl.getByText("POST /api/transactions")).toBeInTheDocument();
    expect(rtl.getByText("POST /api/customers")).toBeInTheDocument();
    expect(rtl.getByText("POST /api/watchlist/import")).toBeInTheDocument();
    expect(rtl.getByText("POST /api/screen")).toBeInTheDocument();
    expect(container.querySelector(".responsive-card-grid")).toBeInTheDocument();
    expect(rtl.getByText(/client_id=core-ingest/)).toBeInTheDocument();
    expect(rtl.getByRole("link", { name: "OpenAPI schema (JSON)" })).toHaveAttribute(
      "href",
      "/api/openapi.json",
    );
  });

  it("gates the page for non-admins", () => {
    h.roles = ["auditor"];
    renderIntegration();
    expect(
      rtl.getByText("This screen requires the administrator role."),
    ).toBeInTheDocument();
  });

  it("validates manual transaction ingest before submit", () => {
    renderIntegration();

    fireEvent.change(rtl.getByLabelText("Transactions JSON"), {
      target: { value: '[{"ref":"TX-1001","customerId":"CUST-000001"}]' },
    });

    expect(rtl.getByText("1 row parsed")).toBeInTheDocument();
    expect(rtl.getByText("Row 1: missing amount")).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: "Ingest batch" })).toBeDisabled();
  });

  it("ingests a validated manual transaction batch and links raised alerts", async () => {
    renderIntegration();

    fireEvent.change(rtl.getByLabelText("Transactions JSON"), {
      target: {
        value:
          '[{"ref":"TX-1001","customerId":"CUST-000001","amount":9000,"direction":"credit","channel":"cash"}]',
      },
    });
    expect(rtl.getByText("1 row ready")).toBeInTheDocument();

    await userEvent.click(rtl.getByRole("button", { name: "Ingest batch" }));

    await waitFor(() =>
      expect(api.ingestTransactions).toHaveBeenCalledWith([
        {
          ref: "TX-1001",
          customerId: "CUST-000001",
          amount: 9000,
          direction: "credit",
          channel: "cash",
        },
      ]),
    );
    expect((await rtl.findAllByText(/1 stored/)).length).toBeGreaterThan(0);

    await userEvent.click(rtl.getByRole("button", { name: /ALRT-0001/ }));
    expect(window.location.hash).toBe("#/alerts");
    expect(peekJump("alerts")?.id).toBe("a1");
  });

  it("surfaces a CTR obligation raised by the ingest with a link to the CTR queue", async () => {
    // issue #302 review P2: the manual-ingest operator must be told a CTR
    // obligation (a filing deadline) was created — never silently.
    api.ingestTransactions.mockResolvedValue({
      batchId: "batch2",
      received: 1,
      stored: 1,
      duplicates: 0,
      unmatched: 0,
      alertsCreated: 0,
      ctrReports: 1,
      alerts: [],
    });
    renderIntegration();

    fireEvent.change(rtl.getByLabelText("Transactions JSON"), {
      target: {
        value:
          '[{"ref":"TX-2001","customerId":"CUST-000001","amount":11000,"direction":"credit","channel":"cash"}]',
      },
    });
    await userEvent.click(rtl.getByRole("button", { name: "Ingest batch" }));

    expect((await rtl.findAllByText(/CTR obligation raised/)).length).toBeGreaterThan(0);
    await userEvent.click(rtl.getByRole("button", { name: "View CTR queue" }));
    expect(window.location.hash).toBe("#/ctr");
  });
});

describe("role-aware sidebar", () => {
  it("hides the admin screens from non-admins and shows them to admins", async () => {
    h.roles = ["analyst_l1"];
    const first = render(<App />);
    await rtl.findByText("Screens run"); // dashboard loaded
    expect(rtl.queryByRole("button", { name: "Users & roles" })).toBeNull();
    expect(rtl.queryByRole("button", { name: "Data integration" })).toBeNull();
    expect(rtl.getAllByRole("button", { name: "Settings" }).length).toBeGreaterThan(0);
    first.unmount();

    h.roles = ["admin"];
    render(<App />);
    expect(await rtl.findByRole("button", { name: "Users & roles" })).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: "Data integration" })).toBeInTheDocument();
  });
});
