import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen as rtl, waitFor } from "@testing-library/react";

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
    closedWith: number | null = null; // records an app-initiated close(code)
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    send(data: string) {
      this.sent.push(data);
    }
    /** App-initiated close: record the code and fire onclose (like a real WS). */
    close(code = 1000) {
      this.closedWith = code;
      this.onclose?.({ code });
    }
    /** Simulate the SERVER closing the socket with a given code. */
    serverClose(code: number) {
      this.onclose?.({ code });
    }
    emit(frame: object) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }
  return {
    FakeSocket,
    sockets: [] as InstanceType<typeof FakeSocket>[],
    config: { model: "test/model", enabled: true, available: true } as {
      model: string;
      enabled: boolean;
      available: boolean;
    },
  };
});

const api = vi.hoisted(() => ({
  getAssistantConfig: vi.fn(async () => h.config),
  openAssistantSocket: vi.fn(() => {
    const s = new h.FakeSocket();
    h.sockets.push(s);
    return s as unknown as WebSocket;
  }),
  listAssistantConversations: vi.fn(async () => [] as unknown[]),
  getAssistantConversationMessages: vi.fn(async () => [] as unknown[]),
}));
vi.mock("../api", () => api);

import "../i18n";
import { takeJump } from "../lib/jump";
import { RouterProvider } from "../router";
import { AssistantPanel } from "./AssistantPanel";

/** The panel calls useRouter for deep-link navigation, so it must mount inside a
 *  RouterProvider (navigation lands on window.location.hash). */
function renderPanel(onClose: () => void = () => {}) {
  return render(
    <RouterProvider>
      <AssistantPanel open onClose={onClose} />
    </RouterProvider>,
  );
}

async function openReadyPanel() {
  renderPanel();
  await waitFor(() => expect(h.sockets.length).toBe(1));
  const ws = h.sockets[0];
  act(() => {
    ws.emit({ type: "auth_ok", username: "analyst1", roles: ["analyst_l1"], model: "test/model" });
  });
  return ws;
}

beforeEach(() => {
  h.sockets.length = 0;
  h.config = { model: "test/model", enabled: true, available: true };
  localStorage.clear();
  window.location.hash = "";
  vi.clearAllMocks();
});

describe("AssistantPanel", () => {
  it("sends a chat frame and renders streamed deltas", async () => {
    const ws = await openReadyPanel();

    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "how many open cases?" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));

    // The user bubble renders and the frame went over the socket.
    expect(rtl.getByText("how many open cases?")).toBeTruthy();
    const sent = ws.sent.map((s) => JSON.parse(s));
    expect(sent.some((f) => f.type === "chat" && f.content === "how many open cases?")).toBe(true);

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "delta", text: "There are " });
      ws.emit({ type: "delta", text: "3 open cases." });
      ws.emit({ type: "message_end", messageId: 2, conversationId: "c1" });
    });
    expect(await rtl.findByText("There are 3 open cases.")).toBeTruthy();

    // Follow-up turns reuse the same conversation id.
    fireEvent.change(input, { target: { value: "and alerts?" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    const last = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(last.conversationId).toBe("c1");
  });

  it("sends the screen the user is on with each chat frame", async () => {
    // The panel reads the current route; land on Cases before opening it.
    window.location.hash = "#/cases";
    const ws = await openReadyPanel();

    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "summarise this" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));

    const frame = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(frame).toMatchObject({ type: "chat", content: "summarise this", screen: "cases" });
  });

  it("shows tool activity chips with their outcome", async () => {
    const ws = await openReadyPanel();
    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "screen Ivan" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "screen_subject", args: { name: "Ivan" } });
      ws.emit({ type: "tool_result", tool: "screen_subject", status: "ok", summary: { total: 2 } });
      ws.emit({ type: "delta", text: "Two candidates matched." });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    expect(await rtl.findByText(/screen_subject/)).toBeTruthy();
    expect(rtl.getByText("Two candidates matched.")).toBeTruthy();
  });

  it("links a case tool chip using the current get_case frame metadata", async () => {
    const ws = await openReadyPanel();

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "get_case", args: { case_id: "case-42" } });
      ws.emit({
        type: "tool_result",
        tool: "get_case",
        status: "ok",
        summary: { found: true, ref: "CASE-0042" },
      });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    fireEvent.click(await rtl.findByRole("button", { name: /CASE-0042/ }));
    expect(window.location.hash).toBe("#/cases");
    expect(takeJump("cases")).toBe("case-42");
  });

  it.each([
    ["customer", "customers", "#/customers"],
    ["case", "cases", "#/cases"],
    ["alert", "alerts", "#/alerts"],
    ["transaction", "transactions", "#/transactions"],
    ["watchlist", "watchlist", "#/watchlist"],
    ["history", "history", "#/history"],
  ] as const)("links a %s record named by structured tool metadata", async (kind, target, hash) => {
    const ws = await openReadyPanel();
    const id = `${kind}-1`;
    const label = `${kind.toUpperCase()}-1`;

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: `lookup_${kind}`, args: {} });
      ws.emit({
        type: "tool_result",
        tool: `lookup_${kind}`,
        status: "ok",
        summary: { record: { type: kind, id, label } },
      });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    fireEvent.click(await rtl.findByRole("button", { name: new RegExp(label) }));
    expect(window.location.hash).toBe(hash);
    expect(takeJump(target)).toBe(id);
  });

  it("surfaces error frames without losing the session", async () => {
    const ws = await openReadyPanel();
    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "error", code: "provider", message: "cannot reach the LLM provider" });
    });
    expect(await rtl.findByText(/cannot reach the LLM provider/)).toBeTruthy();
    // Composer is usable again after the error.
    expect((rtl.getByRole("button", { name: /send/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the unavailable note (and no socket) when not configured", async () => {
    h.config = { model: "test/model", enabled: false, available: false };
    renderPanel();
    expect(await rtl.findByText(/not available/i)).toBeTruthy();
    expect(api.openAssistantSocket).not.toHaveBeenCalled();
  });

  // --- reconnect policy + socket lifecycle (issue #361, FE-1/FE-2) ---

  it("does NOT auto-reconnect on an auth/policy close (4401) — surfaces Reconnect", async () => {
    // Panel setup uses REAL timers (waitFor hangs under fake ones); fake timers
    // are installed only for the close/advance phase, with sync assertions.
    const ws = await openReadyPanel();
    vi.useFakeTimers();
    try {
      act(() => ws.serverClose(4401)); // auth rejected
      // No new socket is opened automatically, no matter how much time passes.
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(h.sockets.length).toBe(1);
      // The manual Reconnect affordance is shown instead.
      expect(rtl.getByRole("button", { name: /reconnect/i })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-reconnects a transient drop with backoff, but bounded (no storm)", async () => {
    const ws = await openReadyPanel();
    vi.useFakeTimers();
    try {
      // A transient close (not an auth/4503 code) schedules a delayed retry —
      // NOT an instant reconnect (the storm bug).
      act(() => ws.serverClose(1006)); // abnormal closure
      expect(h.sockets.length).toBe(1); // nothing yet — it's on a timer
      act(() => {
        vi.advanceTimersByTime(1_000); // first backoff step
      });
      expect(h.sockets.length).toBe(2); // reconnected once

      // Keep failing: attempts are capped, so the socket count can't run away.
      for (let i = 0; i < 10; i++) {
        act(() => h.sockets[h.sockets.length - 1].serverClose(1006));
        act(() => {
          vi.advanceTimersByTime(60_000);
        });
      }
      expect(h.sockets.length).toBe(1 + 5); // initial + exactly MAX_ATTEMPTS retries
      expect(rtl.getByRole("button", { name: /reconnect/i })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes its socket on unmount (no leaked authenticated connection)", async () => {
    const ws = await openReadyPanel();
    expect(ws.closedWith).toBeNull();
    cleanup(); // unmounts the panel
    expect(ws.closedWith).toBe(1000); // app-initiated normal close
  });

  it("recovers from the unavailable state via Retry once configured (#151)", async () => {
    h.config = { model: "test/model", enabled: false, available: false };
    renderPanel();
    expect(await rtl.findByText(/not available/i)).toBeTruthy();
    expect(api.openAssistantSocket).not.toHaveBeenCalled();

    // An admin enables it elsewhere; Retry re-fetches config without a reload and
    // the socket now connects — no need to refresh the page.
    h.config = { model: "test/model", enabled: true, available: true };
    fireEvent.click(rtl.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(api.openAssistantSocket).toHaveBeenCalled());
  });

  // --- "New chat" confirmation (issue #155 / BF-28) ---
  // An accidental "New chat" click used to wipe an investigation thread with no
  // way back. It must now ask first — but only when there's something to lose.

  it("does not render the New chat button on an empty session", async () => {
    await openReadyPanel();
    // Nothing said yet: no thread to discard, so no New-chat affordance at all.
    expect(rtl.queryByRole("button", { name: /new chat/i })).toBeNull();
  });

  it("confirms before clearing a thread, and clears only on confirm", async () => {
    const ws = await openReadyPanel();
    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "how many open cases?" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "delta", text: "There are 3 open cases." });
      ws.emit({ type: "message_end", messageId: 2, conversationId: "c1" });
    });
    expect(await rtl.findByText("There are 3 open cases.")).toBeTruthy();

    // Clicking "New chat" opens the confirm dialog — the thread is still intact.
    // (The drawer itself is also role="dialog", so match the confirm by name.)
    fireEvent.click(rtl.getByRole("button", { name: /new chat/i }));
    const dialog = await rtl.findByRole("dialog", { name: /start a new chat/i });
    expect(dialog).toBeTruthy();
    expect(rtl.getByText("how many open cases?")).toBeTruthy();
    expect(rtl.getByText("There are 3 open cases.")).toBeTruthy();

    // Confirm → thread is discarded and the placeholder prompt returns.
    fireEvent.click(rtl.getByRole("button", { name: /clear chat/i }));
    await waitFor(() =>
      expect(rtl.queryByRole("dialog", { name: /start a new chat/i })).toBeNull(),
    );
    expect(rtl.queryByText("how many open cases?")).toBeNull();
    expect(rtl.queryByText("There are 3 open cases.")).toBeNull();
  });

  it("keeps the thread when the New-chat confirm is cancelled", async () => {
    const ws = await openReadyPanel();
    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "screen Ivan" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "delta", text: "Two candidates matched." });
      ws.emit({ type: "message_end", messageId: 2, conversationId: "c1" });
    });
    expect(await rtl.findByText("Two candidates matched.")).toBeTruthy();

    fireEvent.click(rtl.getByRole("button", { name: /new chat/i }));
    expect(await rtl.findByRole("dialog", { name: /start a new chat/i })).toBeTruthy();
    fireEvent.click(rtl.getByRole("button", { name: /cancel/i }));
    await waitFor(() =>
      expect(rtl.queryByRole("dialog", { name: /start a new chat/i })).toBeNull(),
    );

    // Nothing lost: both turns survive the cancelled reset.
    expect(rtl.getByText("screen Ivan")).toBeTruthy();
    expect(rtl.getByText("Two candidates matched.")).toBeTruthy();
  });

  it("starting a fresh chat reuses no prior conversation id", async () => {
    const ws = await openReadyPanel();
    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "delta", text: "ok" });
      ws.emit({ type: "message_end", messageId: 2, conversationId: "c1" });
    });
    await rtl.findByText("ok");

    fireEvent.click(rtl.getByRole("button", { name: /new chat/i }));
    fireEvent.click(await rtl.findByRole("button", { name: /clear chat/i }));
    await waitFor(() =>
      expect(rtl.queryByRole("dialog", { name: /start a new chat/i })).toBeNull(),
    );

    // The next message starts a brand-new conversation (no carried id).
    fireEvent.change(input, { target: { value: "second" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    const last = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(last.content).toBe("second");
    expect(last.conversationId).toBeNull();
  });

  // --- per-record deep-links from the gateway (issue #197 / #137) ---
  // A list tool's audit summary is only a count, so the client heuristic can't
  // reach the rows it returned. The gateway now ships a `links` array on the
  // tool_result frame; each becomes a clickable "Open" chip under the activity.

  it("renders an Open chip per row a list tool returned and jumps on click", async () => {
    const ws = await openReadyPanel();
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "list_cases", args: { status: "open" } });
      ws.emit({
        type: "tool_result",
        tool: "list_cases",
        status: "ok",
        summary: { count: 2 },
        links: [
          { type: "case", id: "c1", ref: "CASE-1", label: "Acme" },
          { type: "case", id: "c2", ref: "CASE-2", label: "Beta" },
        ],
      });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    // One chip per returned case (the count-only summary linked none itself).
    expect(await rtl.findByRole("button", { name: /CASE-1/ })).toBeTruthy();
    fireEvent.click(rtl.getByRole("button", { name: /CASE-2/ }));
    expect(window.location.hash).toBe("#/cases");
    expect(takeJump("cases")).toBe("c2");
  });

  it("does not double-link a single-record lookup the gateway also returns", async () => {
    const ws = await openReadyPanel();
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "get_case", args: { case_id: "case-42" } });
      ws.emit({
        type: "tool_result",
        tool: "get_case",
        status: "ok",
        summary: { found: true, ref: "CASE-0042" },
        links: [{ type: "case", id: "case-42", ref: "CASE-0042", label: "Acme" }],
      });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    // The chip itself is the jump (#137) — the matching server link is de-duped,
    // so exactly one element names the case, not a chip plus a redundant chip.
    const buttons = await rtl.findAllByRole("button", { name: /CASE-0042/ });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(window.location.hash).toBe("#/cases");
    expect(takeJump("cases")).toBe("case-42");
  });

  it("opens a screening record by subject name, mirroring GlobalSearch", async () => {
    const ws = await openReadyPanel();
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "search_records", args: { q: "putin" } });
      ws.emit({
        type: "tool_result",
        tool: "search_records",
        status: "ok",
        summary: { groups: 1 },
        links: [{ type: "screening", id: "run-9", ref: null, label: "Vladimir Putin" }],
      });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    fireEvent.click(await rtl.findByRole("button", { name: /Vladimir Putin/ }));
    expect(window.location.hash).toBe("#/history");
    // History finds runs by subject name, so the run id is not the jump key.
    expect(takeJump("historySubject")).toBe("Vladimir Putin");
  });

  it("keeps both the customer-filter chip and a chip per returned row", async () => {
    // A list_cases filtered by a customer infers a *customer* chip client-side
    // (#137); the gateway's row links are *cases*. Different kinds, so the
    // de-dupe drops neither — the customer chip and each case row both render.
    const ws = await openReadyPanel();
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "list_cases", args: { customer_id: "cust-1" } });
      ws.emit({
        type: "tool_result",
        tool: "list_cases",
        status: "ok",
        summary: { count: 2 },
        links: [
          { type: "case", id: "c1", ref: "CASE-1", label: "Acme" },
          { type: "case", id: "c2", ref: "CASE-2", label: "Beta" },
        ],
      });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    // Each returned case keeps its own row chip…
    expect(await rtl.findByRole("button", { name: /CASE-1/ })).toBeTruthy();
    expect(rtl.getByRole("button", { name: /CASE-2/ })).toBeTruthy();
    // …and the activity chip still carries its inferred customer-filter jump.
    fireEvent.click(rtl.getByRole("button", { name: /list_cases/ }));
    expect(window.location.hash).toBe("#/customers");
    expect(takeJump("customers")).toBe("cust-1");
  });
});

describe("AssistantPanel — phase 3 (history recall + prose links, issue #195)", () => {
  it("linkifies a record ref the assistant repeats in its answer", async () => {
    const ws = await openReadyPanel();

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "get_case", args: { case_id: "case-42" } });
      ws.emit({
        type: "tool_result",
        tool: "get_case",
        status: "ok",
        summary: { found: true, ref: "CASE-0042" },
      });
      ws.emit({ type: "delta", text: "The case CASE-0042 is still open." });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    // Exact name match → the inline prose link, not the "… · CASE-0042" chip.
    const proseLink = await rtl.findByRole("button", { name: "CASE-0042" });
    fireEvent.click(proseLink);
    expect(window.location.hash).toBe("#/cases");
    expect(takeJump("cases")).toBe("case-42");
  });

  it("linkifies a listed record the assistant cites by name in its prose (#197 → prose)", async () => {
    // A list tool's rows are reachable as "Open" chips (#197); a row the model
    // then names in its answer must also be clickable inline, not only as a chip.
    const ws = await openReadyPanel();

    act(() => {
      ws.emit({ type: "conversation", conversationId: "c1" });
      ws.emit({ type: "tool_call", tool: "list_cases", args: { status: "open" } });
      ws.emit({
        type: "tool_result",
        tool: "list_cases",
        status: "ok",
        summary: { count: 2 },
        links: [
          { type: "case", id: "c1", ref: "CASE-1", label: "Acme" },
          { type: "case", id: "c2", ref: "CASE-2", label: "Beta" },
        ],
      });
      ws.emit({ type: "delta", text: "Beta is the highest risk — review it first." });
      ws.emit({ type: "message_end", messageId: 4, conversationId: "c1" });
    });

    // The "Open" chip for the row shows its ref ("CASE-2"), so a "Beta" button can
    // only be the inline prose link — clicking it jumps to that case.
    const proseLink = await rtl.findByRole("button", { name: "Beta" });
    fireEvent.click(proseLink);
    expect(window.location.hash).toBe("#/cases");
    expect(takeJump("cases")).toBe("c2");
  });

  it("lists past conversations and resumes one, keeping its id", async () => {
    api.listAssistantConversations.mockResolvedValueOnce([
      { id: "c-old", title: "Acme review", createdTs: 1, updatedTs: 2 },
    ]);
    api.getAssistantConversationMessages.mockResolvedValueOnce([
      { id: 1, ts: 1, role: "user", content: "what about Acme?" },
      { id: 2, ts: 2, role: "assistant", content: "Acme has 2 open alerts." },
    ]);
    const ws = await openReadyPanel();

    fireEvent.click(rtl.getByRole("button", { name: /recent chats/i }));
    const row = await rtl.findByRole("button", { name: /acme review/i });
    fireEvent.click(row);

    // The resumed turns render...
    expect(await rtl.findByText("Acme has 2 open alerts.")).toBeTruthy();
    // ...and a follow-up continues the SAME conversation id over the socket.
    const input = rtl.getByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "and its cases?" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    const last = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(last.conversationId).toBe("c-old");
  });

  it("restores the active conversation after a reload (remount)", async () => {
    // First mount: a live turn persists its conversation id to localStorage.
    const ws = await openReadyPanel();
    const input = await rtl.findByPlaceholderText(/ask/i);
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.click(rtl.getByRole("button", { name: /send/i }));
    act(() => {
      ws.emit({ type: "conversation", conversationId: "c-keep" });
      ws.emit({ type: "delta", text: "hello" });
      ws.emit({ type: "message_end", messageId: 2, conversationId: "c-keep" });
    });
    await rtl.findByText("hello");

    cleanup(); // simulate a page reload — unmount everything

    api.getAssistantConversationMessages.mockResolvedValueOnce([
      { id: 1, ts: 1, role: "user", content: "hi" },
      { id: 2, ts: 2, role: "assistant", content: "hello again" },
    ]);
    renderPanel();

    expect(await rtl.findByText("hello again")).toBeTruthy();
    expect(api.getAssistantConversationMessages).toHaveBeenCalledWith("c-keep");
  });
});
