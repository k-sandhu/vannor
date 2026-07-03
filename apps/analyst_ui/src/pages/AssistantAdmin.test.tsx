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

const api = vi.hoisted(() => ({
  getAssistantConfig: vi.fn(),
  setAssistantConfig: vi.fn(),
  testAssistantModel: vi.fn(),
  getAssistantHealth: vi.fn(),
  listAssistantActions: vi.fn(),
}));
vi.mock("../api", () => api);

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { AssistantAdmin } from "./AssistantAdmin";

function renderPage() {
  return render(
    <ToastProvider>
      <AssistantAdmin />
    </ToastProvider>,
  );
}

beforeEach(() => {
  h.roles = ["admin"];
  vi.clearAllMocks();
  api.getAssistantConfig.mockResolvedValue({
    model: "anthropic/claude-haiku-4.5",
    enabled: true,
    available: false,
    updatedTs: null,
    updatedBy: null,
  });
  // The activity card loads on mount; default to a healthy-but-empty state so the
  // config-focused tests don't need to know about it.
  api.getAssistantHealth.mockResolvedValue({
    available: false,
    enabled: true,
    model: "anthropic/claude-haiku-4.5",
    ok24H: 0,
    refused24H: 0,
    error24H: 0,
    total24H: 0,
    lastOkTs: null,
    lastActionTs: null,
  });
  api.listAssistantActions.mockResolvedValue([]);
});

describe("AssistantAdmin", () => {
  it("gates non-admins", async () => {
    h.roles = ["analyst_l1"];
    renderPage();
    expect(await rtl.findByText(/administrator role/i)).toBeTruthy();
    expect(api.getAssistantConfig).not.toHaveBeenCalled();
  });

  it("loads config and saves changes", async () => {
    api.setAssistantConfig.mockResolvedValue({
      model: "openai/gpt-4o-mini",
      enabled: true,
      available: true,
      updatedTs: 1,
      updatedBy: "admin1",
    });
    renderPage();

    const input = (await rtl.findByLabelText(/model/i)) as HTMLInputElement;
    expect(input.value).toBe("anthropic/claude-haiku-4.5");

    fireEvent.change(input, { target: { value: "openai/gpt-4o-mini" } });
    fireEvent.click(rtl.getByRole("button", { name: /save/i }));

    await waitFor(() =>
      expect(api.setAssistantConfig).toHaveBeenCalledWith({
        model: "openai/gpt-4o-mini",
        enabled: true,
      }),
    );
  });

  it("explains the missing API key (env-only, never entered here)", async () => {
    renderPage();
    expect(await rtl.findByText(/OPENROUTER_API_KEY/)).toBeTruthy();
  });

  // --- "test model" diagnostic + validation (#151 / BF-24) ---

  it("tests the model and reports reachability with latency", async () => {
    api.testAssistantModel.mockResolvedValue({ ok: true, model: "openai/gpt-4o-mini", latencyMs: 123 });
    renderPage();
    const input = (await rtl.findByLabelText(/model/i)) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "openai/gpt-4o-mini" } });
    fireEvent.click(rtl.getByRole("button", { name: /test model/i }));
    await waitFor(() => expect(api.testAssistantModel).toHaveBeenCalledWith("openai/gpt-4o-mini"));
    expect(await rtl.findByText(/reachable/i)).toBeTruthy();
    expect(rtl.getByText(/123/)).toBeTruthy();
  });

  it("surfaces a failed model test (a typo is caught before chat use)", async () => {
    api.testAssistantModel.mockResolvedValue({
      ok: false,
      model: "bogus/model",
      error: "the model id was not found at the provider",
    });
    renderPage();
    const input = (await rtl.findByLabelText(/model/i)) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "bogus/model" } });
    fireEvent.click(rtl.getByRole("button", { name: /test model/i }));
    expect(await rtl.findByText(/not found at the provider/i)).toBeTruthy();
  });

  it("rejects an invalid model id (whitespace) without calling the API", async () => {
    renderPage();
    const input = (await rtl.findByLabelText(/model/i)) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "bad model id" } });
    fireEvent.click(rtl.getByRole("button", { name: /save/i }));
    expect(await rtl.findByText(/valid model id/i)).toBeTruthy();
    expect(api.setAssistantConfig).not.toHaveBeenCalled();
    expect(api.testAssistantModel).not.toHaveBeenCalled();
  });

  // --- assistant activity (operational status + action audit, #272) ---

  it("renders the activity health summary + recent actions table", async () => {
    api.getAssistantHealth.mockResolvedValue({
      available: true,
      enabled: true,
      model: "openai/gpt-4o-mini",
      ok24H: 12,
      refused24H: 1,
      error24H: 2,
      total24H: 15,
      lastOkTs: Date.now() - 4 * 60_000,
      lastActionTs: Date.now() - 60_000,
    });
    api.listAssistantActions.mockResolvedValue([
      { id: 3, ts: Date.now() - 60_000, actor: "analyst1", tool: "get_case", status: "ok", errorClass: null },
      { id: 2, ts: Date.now() - 120_000, actor: "analyst1", tool: "list_cases", status: "refused", errorClass: "refused" },
      { id: 1, ts: Date.now() - 180_000, actor: "manager1", tool: "get_customer", status: "error", errorClass: "upstream_unreachable" },
    ]);
    renderPage();

    // Health summary line: availability + 24h breakdown.
    expect(await rtl.findByText(/Available/)).toBeTruthy();
    expect(rtl.getByText(/15 calls \/ 2 errors in 24h/)).toBeTruthy();

    // The action rows render (tool + actor) without any args/chat content.
    expect(rtl.getByText("get_case")).toBeTruthy();
    expect(rtl.getByText("list_cases")).toBeTruthy();
    expect(rtl.getByText("get_customer")).toBeTruthy();
    expect(rtl.getByText("upstream_unreachable")).toBeTruthy();
    expect(api.listAssistantActions).toHaveBeenCalled();
  });

  it("shows an empty state when the assistant has no recorded actions", async () => {
    renderPage();
    // The default mocks return an empty list + zero-call health.
    expect(await rtl.findByText(/No assistant tool actions recorded yet/i)).toBeTruthy();
  });
});
