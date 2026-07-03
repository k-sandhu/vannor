import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor } from "@testing-library/react";

// Mutable role set so each test can act as analyst or admin.
const h = vi.hoisted(() => ({ roles: ["admin"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "admin1",
  roles: () => h.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({ getSystemHealth: vi.fn() }));
vi.mock("../api", () => api);

// SectionHeader's Breadcrumbs uses useRouterOptional — return null so the page
// renders without a RouterProvider.
vi.mock("../router", () => ({
  useRouter: () => ({ navigate: vi.fn(), route: "system" }),
  useRouterOptional: () => null,
}));

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { SystemHealth } from "./SystemHealth";

const HEALTH = {
  overall: "ok",
  checkedTs: 1_781_751_600_000,
  dependencies: [
    { name: "database", status: "ok", detail: "reachable (sqlite+aiosqlite)", latencyMs: 1.2 },
    { name: "yente", status: "ok", detail: "healthz 200", latencyMs: 12.5 },
    { name: "elasticsearch", status: "ok", detail: "index reachable via yente", latencyMs: 12.6 },
    { name: "minio", status: "ok", detail: "reachable (minio:9000)", latencyMs: 0.4 },
    { name: "keycloak", status: "ok", detail: "JWKS reachable (1 keys)", latencyMs: 8.0 },
    { name: "assistant", status: "degraded", detail: "no API key configured", latencyMs: null },
    { name: "migrations", status: "ok", detail: "at head (0009_customer_kyc_edd)", latencyMs: null },
  ],
};

function renderPage() {
  return render(
    <ToastProvider>
      <SystemHealth />
    </ToastProvider>,
  );
}

beforeEach(() => {
  h.roles = ["admin"];
  vi.clearAllMocks();
  api.getSystemHealth.mockResolvedValue(structuredClone(HEALTH));
});

describe("SystemHealth", () => {
  it("gates non-admins (no health fetch)", async () => {
    h.roles = ["analyst_l1"];
    renderPage();
    expect(await rtl.findByText(/administrator role/i)).toBeTruthy();
    expect(api.getSystemHealth).not.toHaveBeenCalled();
  });

  it("renders a card per dependency with detail + latency", async () => {
    renderPage();
    // Friendly dependency names surface.
    expect(await rtl.findByText("Database")).toBeTruthy();
    expect(rtl.getByText(/Screening API \(yente\)/)).toBeTruthy();
    expect(rtl.getByText(/Identity \(Keycloak/)).toBeTruthy();
    // A detail line + a latency reading render (database's 1.2 ms rounds to 1).
    expect(rtl.getByText("healthz 200")).toBeTruthy();
    expect(rtl.getByText("1 ms")).toBeTruthy();
    // The all-healthy banner (overall ok).
    expect(rtl.getByText(/All dependencies are healthy/i)).toBeTruthy();
  });

  it("shows a down banner when overall is down", async () => {
    api.getSystemHealth.mockResolvedValue({
      ...structuredClone(HEALTH),
      overall: "down",
      dependencies: [
        ...HEALTH.dependencies.filter((d) => d.name !== "yente"),
        { name: "yente", status: "down", detail: "unreachable: ConnectError", latencyMs: 4000 },
      ],
    });
    renderPage();
    expect(await rtl.findByText(/critical dependency is down/i)).toBeTruthy();
    // The down dependency's detail surfaces.
    expect(rtl.getByText(/unreachable: ConnectError/)).toBeTruthy();
  });

  it("refresh re-fetches the health board", async () => {
    renderPage();
    // Initial load.
    await waitFor(() => expect(api.getSystemHealth).toHaveBeenCalledTimes(1));
    // FreshnessStamp renders a refresh button (aria-label "Refresh").
    fireEvent.click(await rtl.findByRole("button", { name: /refresh/i }));
    await waitFor(() => expect(api.getSystemHealth).toHaveBeenCalledTimes(2));
  });
});
