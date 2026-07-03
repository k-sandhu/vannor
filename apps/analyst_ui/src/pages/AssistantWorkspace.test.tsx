import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen as rtl, waitFor } from "@testing-library/react";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const h = vi.hoisted(() => {
  class FakeSocket {
    readyState = 1; // WebSocket.OPEN
    sent: string[] = [];
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    send(data: string) {
      this.sent.push(data);
    }
    emit(frame: object) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }
  return {
    FakeSocket,
    sockets: [] as InstanceType<typeof FakeSocket>[],
  };
});

const api = vi.hoisted(() => ({
  getAssistantConfig: vi.fn(async () => ({
    model: "test/model",
    enabled: true,
    available: true,
  })),
  openAssistantSocket: vi.fn(() => {
    const s = new h.FakeSocket();
    h.sockets.push(s);
    return s as unknown as WebSocket;
  }),
  listAssistantConversations: vi.fn(async () => [
    { id: "c-old", title: "Acme review", createdTs: 1, updatedTs: 2 },
  ]),
  getAssistantConversationMessages: vi.fn(async () => [
    { id: 1, ts: 1, role: "user", content: "what about Acme?" },
    { id: 2, ts: 2, role: "assistant", content: "Acme has 2 open alerts." },
  ]),
}));
vi.mock("../api", () => api);

import "../i18n";
import { RouterProvider } from "../router";
import { AssistantWorkspace } from "./AssistantWorkspace";

function renderWorkspace() {
  return render(
    <RouterProvider>
      <AssistantWorkspace />
    </RouterProvider>,
  );
}

beforeEach(() => {
  h.sockets.length = 0;
  localStorage.clear();
  window.location.hash = "";
  vi.clearAllMocks();
});

describe("AssistantWorkspace", () => {
  it("renders a full-screen assistant workspace with visible conversation history", async () => {
    renderWorkspace();

    expect(await rtl.findByTestId("assistant-workspace")).toBeInTheDocument();
    expect(rtl.getAllByText("Assistant").length).toBeGreaterThanOrEqual(1);
    expect(
      rtl.getAllByText("Ask about screening, cases, customers, alerts and analytics.").length,
    ).toBeGreaterThanOrEqual(1);
    expect(await rtl.findByRole("button", { name: /Acme review/i })).toBeInTheDocument();
    expect(api.listAssistantConversations).toHaveBeenCalled();
  });

  it("surfaces an always-visible New chat button in the full-screen window", async () => {
    renderWorkspace();
    // The drawer only shows New chat once a thread exists; the workspace keeps it
    // present in the chat header so starting fresh is obvious even when empty.
    expect(await rtl.findByRole("button", { name: /new chat/i })).toBeInTheDocument();
  });

  it("rebuilds tool-activity chips and per-record cards when resuming a thread (#197)", async () => {
    api.getAssistantConversationMessages.mockResolvedValueOnce([
      { id: 1, ts: 1, role: "user", content: "any open cases?" },
      {
        id: 2,
        ts: 2,
        role: "tool",
        content: "",
        toolName: "list_cases",
        toolStatus: "ok",
        summary: { count: 1 },
        links: [{ type: "case", id: "case-9", ref: "CASE-9", label: "Acme Corp" }],
        args: {},
      },
      { id: 3, ts: 3, role: "assistant", content: "Yes — CASE-9 is open." },
    ]);

    renderWorkspace();
    await waitFor(() => expect(h.sockets.length).toBe(1));
    act(() => {
      h.sockets[0].emit({
        type: "auth_ok",
        username: "analyst1",
        roles: ["analyst_l1"],
        model: "test/model",
      });
    });

    fireEvent.click(await rtl.findByRole("button", { name: /Acme review/i }));

    // The tool-activity chip is rebuilt (it was never persisted before) …
    expect(await rtl.findByText(/list_cases/)).toBeInTheDocument();
    // … and the record is reachable again — both as the per-record "Open" card
    // and as the linkified ref the assistant cited in prose; clicking navigates.
    const cards = rtl.getAllByRole("button", { name: /CASE-9/ });
    expect(cards.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(cards[0]);
    expect(window.location.hash).toContain("cases");
  });

  it("resumes a history thread and sends follow-up turns with the resumed id", async () => {
    renderWorkspace();
    await waitFor(() => expect(h.sockets.length).toBe(1));
    const ws = h.sockets[0];
    act(() => {
      ws.emit({ type: "auth_ok", username: "analyst1", roles: ["analyst_l1"], model: "test/model" });
    });

    fireEvent.click(await rtl.findByRole("button", { name: /Acme review/i }));
    expect(await rtl.findByText("Acme has 2 open alerts.")).toBeInTheDocument();
    expect(api.getAssistantConversationMessages).toHaveBeenCalledWith("c-old");

    const input = rtl.getByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "and its cases?" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));

    const last = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(last).toMatchObject({
      type: "chat",
      content: "and its cases?",
      conversationId: "c-old",
    });
  });
});
