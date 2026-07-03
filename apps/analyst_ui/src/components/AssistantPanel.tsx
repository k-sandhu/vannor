import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getAssistantConfig,
  getAssistantConversationMessages,
  listAssistantConversations,
  openAssistantSocket,
  type AssistantConfig,
  type AssistantConversation,
  type AssistantLink,
  type AssistantServerFrame,
  type SearchHitType,
} from "../api";
import { setJump, type JumpTarget } from "../lib/jump";
import { useRouter, type Route } from "../router";
import { linkifyRefs } from "../lib/assistantLinks";
import { renderMarkdown } from "../lib/markdown";
import { roles } from "../auth";
import { formatDate } from "../lib/format";
import { Button, Drawer } from "./ui";
import { useConfirm } from "./ConfirmDialog";
import { IconSparkle } from "./icons";

type RecordKind = "customer" | "case" | "alert" | "transaction" | "watchlist" | "history";

type ToolLink = {
  kind: RecordKind;
  target: JumpTarget;
  route: Route;
  id: string;
  label: string | null;
  // The record's structured ref (e.g. "CASE-1"), when known — so a ref the
  // assistant cites in prose linkifies even when the label is a subject name.
  ref?: string | null;
};

/** What the conversation view renders, in order. Tool chips sit inline in the
 *  flow so the user sees what the assistant looked up (action transparency); a
 *  chip with a resolved record links straight to it (#137). */
type ChatItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; streaming?: boolean }
  | {
      kind: "tool";
      tool: string;
      status: "running" | "ok" | "refused" | "error";
      // Single record inferred client-side from the frame (args/summary, #137) —
      // jumps on the chip itself. Resolves single-record look-ups (get_case) and
      // filter args (a customer id), but never the rows a list tool returned.
      link?: ToolLink | null;
      // Per-record deep-links the gateway derived from the tool's real output
      // (issue #197) — the only way to reach the rows a list tool returned.
      links?: AssistantLink[];
    }
  | { kind: "error"; text: string };

type PanelStatus = "idle" | "connecting" | "ready" | "closed" | "unavailable";

// Reconnect policy (issue #361): a transient socket drop retries with bounded
// exponential backoff; auth/policy closes (4401/4403/1008) and "not configured"
// (4503) never auto-retry. After the attempts cap, the manual Reconnect button
// takes over. The previous behavior reconnected instantly and unboundedly — a
// connection storm against the gateway (and Keycloak, via the per-attempt
// freshToken) during any assistant outage or session expiry.
const RECONNECT_MAX_ATTEMPTS = 5;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;
type PanelView = "thread" | "history";
type AssistantPanelVariant = "drawer" | "workspace";

/** The current conversation id is remembered here so the thread survives a full
 *  page reload (it's refetched on next open); "New chat" clears it. */
const CONV_KEY = "aml.assistant.conv.v1";

/** The assistant chat drawer (ADR 0012; epic #76 — read-only Phase 1 + Phase-3
 *  UX, issue #195).
 *
 *  Kept mounted by the shell so the conversation survives close/reopen; the
 *  drawer itself only renders while `open`. The socket authenticates with the
 *  caller's own token — the assistant can never see more than the caller. */
export function AssistantPanel({
  open,
  onClose,
  variant = "drawer",
}: {
  open: boolean;
  onClose: () => void;
  variant?: AssistantPanelVariant;
}) {
  const { t, i18n } = useTranslation();
  const { navigate, route } = useRouter();
  const [config, setConfig] = useState<AssistantConfig | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<PanelStatus>("idle");
  const [view, setView] = useState<PanelView>("thread");
  const [conversations, setConversations] = useState<AssistantConversation[] | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const convRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Every record the assistant has resolved this session, so a ref it repeats in
  // prose (e.g. CASE-1) can be linkified — but only when it was really looked up.
  const linksRef = useRef<ToolLink[]>([]);
  const restoredRef = useRef(false);
  const [confirm, confirmDialog] = useConfirm();

  // Availability (and the model id for the kicker) — fetched on first open.
  useEffect(() => {
    if (!open || config !== null) return;
    getAssistantConfig()
      .then(setConfig)
      .catch(() => setConfig({ model: "", enabled: false, available: false }));
  }, [open, config]);

  // Recover from the "not configured / unavailable" state without a full reload:
  // re-fetch config (an admin may have just enabled it or fixed the model) and
  // re-arm the socket connect so a transient config-load failure is retryable
  // (#151 / BF-24).
  const retryAvailability = useCallback(() => {
    setStatus("idle");
    getAssistantConfig()
      .then(setConfig)
      .catch(() => setConfig({ model: "", enabled: false, available: false }));
  }, []);

  const setConv = useCallback((id: string | null) => {
    convRef.current = id;
    try {
      if (id) localStorage.setItem(CONV_KEY, id);
      else localStorage.removeItem(CONV_KEY);
    } catch {
      /* private mode / quota — the thread just won't survive a reload */
    }
  }, []);

  // Remember a resolved record so its ref or name can be linkified in later
  // prose. Latest wins (the tool_result supersedes the tool_call id); a record
  // with only a ref (no display name) is still worth keeping for ref citations.
  const collectLink = useCallback((link: ToolLink | null) => {
    if (!link || (!link.label && !link.ref)) return;
    linksRef.current = [
      ...linksRef.current.filter((l) => !(l.kind === link.kind && l.id === link.id)),
      link,
    ];
  }, []);

  /** Reopen a saved thread: load its messages and continue the same id on the
   *  socket. A gone/forbidden id (404) just starts a fresh session. */
  const resume = useCallback(
    async (id: string) => {
      try {
        const msgs = await getAssistantConversationMessages(id);
        // Rebuild the thread — including the tool-activity chips + per-record
        // "Open" cards the live session showed. The gateway now persists each
        // tool's status/summary/links/args (issue #197), so we replay them
        // through the same link inference the live frames use and refill the
        // prose link set, so a resumed answer is as navigable as a live one.
        linksRef.current = [];
        const loaded: ChatItem[] = [];
        for (const m of msgs) {
          if (m.role === "user") {
            loaded.push({ kind: "user", text: m.content });
          } else if (m.role === "assistant") {
            loaded.push({ kind: "assistant", text: m.content });
          } else if (m.role === "tool" && m.toolName) {
            const status = (m.toolStatus ?? "ok") as "ok" | "refused" | "error";
            const link = mergeToolLink(
              toolLinkFromFrame(m.toolName, m.args ?? undefined),
              m.toolName,
              m.summary ?? undefined,
            );
            collectLink(link);
            const links = m.links ?? undefined;
            if (status === "ok") links?.forEach((l) => collectLink(toolLinkFromAssistant(l)));
            loaded.push({
              kind: "tool",
              tool: m.toolName,
              status,
              link,
              links: status === "ok" ? links : undefined,
            });
          }
        }
        setConv(id);
        setItems(loaded);
        setView("thread");
      } catch {
        setConv(null);
        setItems([]);
        setView("thread");
      }
    },
    [setConv, collectLink],
  );

  const handleFrame = useCallback(
    (frame: AssistantServerFrame) => {
      switch (frame.type) {
        case "auth_ok":
          reconnectAttemptsRef.current = 0; // a good session resets the retry budget
          setStatus("ready");
          break;
        case "conversation":
          setConv(frame.conversationId);
          break;
        case "delta":
          setItems((prev) => {
            const last = prev[prev.length - 1];
            if (last?.kind === "assistant" && last.streaming) {
              return [...prev.slice(0, -1), { ...last, text: last.text + frame.text }];
            }
            return [...prev, { kind: "assistant", text: frame.text, streaming: true }];
          });
          break;
        case "tool_call": {
          const link = toolLinkFromFrame(frame.tool, frame.args);
          collectLink(link);
          setItems((prev) => [...prev, { kind: "tool", tool: frame.tool, status: "running", link }]);
          break;
        }
        case "tool_result":
          setItems((prev) => {
            // Resolve the most recent still-running chip for this tool.
            for (let i = prev.length - 1; i >= 0; i--) {
              const it = prev[i];
              if (it.kind === "tool" && it.tool === frame.tool && it.status === "running") {
                const link = mergeToolLink(it.link ?? null, frame.tool, frame.summary);
                collectLink(link); // keep the session link set in sync for prose linking
                // The per-record links the gateway derived (issue #197) also feed
                // prose linking, so a row the assistant cites by ref or name in its
                // answer is clickable inline — not only as an "Open" chip below.
                if (frame.status === "ok") {
                  frame.links?.forEach((l) => collectLink(toolLinkFromAssistant(l)));
                }
                const next = [...prev];
                next[i] = {
                  kind: "tool",
                  tool: frame.tool,
                  status: frame.status,
                  link,
                  links: frame.status === "ok" ? frame.links : undefined,
                };
                return next;
              }
            }
            return prev;
          });
          break;
        case "message_end":
          setItems((prev) =>
            prev.map((it) => (it.kind === "assistant" ? { ...it, streaming: false } : it)),
          );
          setBusy(false);
          break;
        case "error":
          setItems((prev) => [
            ...prev.map((it) => (it.kind === "assistant" ? { ...it, streaming: false } : it)),
            { kind: "error", text: frame.message },
          ]);
          setBusy(false);
          break;
        default:
          break;
      }
    },
    [setConv, collectLink],
  );

  const connect = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setStatus("connecting");
    const ws = openAssistantSocket();
    wsRef.current = ws;
    ws.onmessage = (ev) => {
      try {
        handleFrame(JSON.parse(ev.data as string) as AssistantServerFrame);
      } catch {
        /* tolerate a malformed frame */
      }
    };
    ws.onclose = (ev) => {
      wsRef.current = null;
      setBusy(false);
      if (ev.code === 4503) {
        setStatus("unavailable"); // not configured — the Retry CTA re-arms via config
        return;
      }
      if (ev.code === 4401 || ev.code === 4403 || ev.code === 1008) {
        // Auth/policy close: retrying can only loop (and hammer Keycloak via the
        // per-attempt freshToken) — surface the manual Reconnect button instead.
        setStatus("closed");
        return;
      }
      // Transient drop: bounded exponential backoff, then hand over to the button.
      if (reconnectAttemptsRef.current < RECONNECT_MAX_ATTEMPTS) {
        const delay = Math.min(
          RECONNECT_BASE_MS * 2 ** reconnectAttemptsRef.current,
          RECONNECT_CAP_MS,
        );
        reconnectAttemptsRef.current += 1;
        setStatus("connecting");
        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = null;
          connect();
        }, delay);
      } else {
        setStatus("closed");
      }
    };
  }, [handleFrame]);

  /** The manual Reconnect button: a deliberate user retry gets a fresh backoff
   *  budget (auto-retries never reset it — only a successful auth does). */
  const reconnectNow = useCallback(() => {
    reconnectAttemptsRef.current = 0;
    connect();
  }, [connect]);

  // Connect lazily: first open with a configured assistant. Only "idle" connects
  // here — reconnection after a drop is owned by the backoff in onclose and the
  // manual button (the old status==="closed" arm re-armed an unbounded hot loop).
  useEffect(() => {
    if (!open || !config?.available || wsRef.current) return;
    if (status === "idle") connect();
  }, [open, config, status, connect]);

  // Close the socket on unmount (issue #361). The drawer instance is persistent,
  // but the routed AssistantWorkspace page mounts its own panel — navigating away
  // used to leak a live authenticated socket per visit, and late frames called
  // setState on an unmounted component. Handlers are nulled BEFORE close so the
  // close event can't re-enter the backoff. The status/attempts reset keeps
  // StrictMode's simulated remount (and any future remount) able to reconnect.
  useEffect(
    () => () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      const ws = wsRef.current;
      if (ws) {
        ws.onmessage = null;
        ws.onclose = null;
        try {
          ws.close(1000);
        } catch {
          /* already closing */
        }
        wsRef.current = null;
      }
      reconnectAttemptsRef.current = 0;
      setStatus("idle");
    },
    [],
  );

  // Reopen an in-flight conversation across a page reload: the active id is in
  // localStorage; refetch its messages once so the user returns to their thread.
  useEffect(() => {
    if (!open || !config?.available || restoredRef.current) return;
    restoredRef.current = true;
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(CONV_KEY);
    } catch {
      stored = null;
    }
    if (stored) void resume(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, config]);

  // Keep the newest message in view while streaming.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items, open, view]);

  function send() {
    const text = input.trim();
    const ws = wsRef.current;
    if (!text || busy || status !== "ready" || !ws || ws.readyState !== WebSocket.OPEN) return;
    setItems((prev) => [...prev, { kind: "user", text }]);
    setInput("");
    setBusy(true);
    // `screen` tells the assistant which screen the analyst is on (a route id),
    // so "this case" / "these alerts" resolve to what they're looking at.
    ws.send(
      JSON.stringify({
        type: "chat",
        content: text,
        conversationId: convRef.current,
        screen: route,
      }),
    );
  }

  function clearThread() {
    setConv(null);
    linksRef.current = [];
    setItems([]);
  }

  function openToolLink(link: ToolLink) {
    setJump(link.target, link.id, link.label);
    navigate(link.route);
    onClose();
  }

  // Jump to one of the records the gateway said this tool returned (issue #197).
  // Mirrors GlobalSearch's PAGE_OF/JUMP_OF; screening runs are addressed by
  // subject name in History (their id is a run id), every other type by its id.
  function openRecord(link: AssistantLink) {
    const jumpId = link.type === "screening" ? link.label ?? link.id : link.id;
    setJump(JUMP_OF_TYPE[link.type], jumpId, link.label ?? link.ref ?? null);
    navigate(PAGE_OF_TYPE[link.type]);
    onClose();
  }

  // Discarding a thread is unrecoverable, so confirm first when there's an
  // actual conversation to lose (issue #155 / BF-28). An empty session has
  // nothing to protect — clear straight through.
  async function newChat() {
    const messages = items.filter(
      (it) => it.kind === "user" || it.kind === "assistant",
    ).length;
    if (messages > 0) {
      const ok = await confirm({
        title: t("assistantNewChatConfirmTitle"),
        message: t("assistantNewChatConfirmBody", { n: messages }),
        confirmLabel: t("assistantNewChatConfirmCta"),
        danger: true,
      });
      if (!ok) return;
    }
    clearThread();
  }

  // --- conversation history (issue #195) ---------------------------------------

  const loadConversations = useCallback(async () => {
    setHistoryBusy(true);
    try {
      setConversations(await listAssistantConversations());
    } catch {
      setConversations([]);
    } finally {
      setHistoryBusy(false);
    }
  }, []);

  // The full-screen workspace keeps history visible instead of hiding it behind
  // the drawer's "Recent chats" view, so load it as soon as the page opens.
  useEffect(() => {
    if (!open || variant !== "workspace") return;
    void loadConversations();
  }, [open, variant, loadConversations]);

  function openHistory() {
    setView("history");
    void loadConversations();
  }

  if (!open) return null;

  const TOOL_TONE: Record<string, string> = {
    running: "gray",
    ok: "green",
    refused: "amber",
    error: "red",
  };

  // Render an answer as Markdown (the model replies in Markdown), with any
  // resolved record refs it repeats in the prose turned into navigation links.
  // The linkify callback runs over each plain-text run the parser emits, so refs
  // stay clickable even inside bold/lists, while code spans are left literal.
  const renderAssistantText = (text: string) =>
    renderMarkdown(text, (run, runKey) =>
      linkifyRefs(run, linksRef.current).map((seg, k) =>
        typeof seg === "string" ? (
          seg
        ) : (
          <button
            key={`${runKey}-${k}`}
            type="button"
            className="lnk"
            onClick={() => openToolLink(seg.link)}
          >
            {seg.ref}
          </button>
        ),
      ),
    );

  const composer = (
    <div className="row" style={{ gap: 8, width: "100%" }}>
      <input
        className="input"
        style={{ flex: 1 }}
        value={input}
        placeholder={t("assistantPlaceholder")}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            send();
          }
        }}
        disabled={status !== "ready"}
        aria-label={t("assistantPlaceholder")}
      />
      <Button variant="primary" onClick={send} disabled={busy || status !== "ready"}>
        {t("assistantSend")}
      </Button>
    </div>
  );

  const renderHistoryView = (showBack: boolean) => (
    <div className="assistant-history-list">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <strong style={{ fontSize: 13 }}>{t("assistantHistory")}</strong>
        {showBack && (
          <Button variant="ghost" className="sm" onClick={() => setView("thread")}>
            {t("assistantBack")}
          </Button>
        )}
      </div>
      {historyBusy || conversations === null ? (
        <p className="muted">{t("assistantConnecting")}</p>
      ) : conversations.length === 0 ? (
        <p className="muted">{t("assistantHistoryEmpty")}</p>
      ) : (
        conversations.map((c) => (
          <button
            key={c.id}
            type="button"
            className="statline"
            style={{ display: "flex", justifyContent: "space-between", gap: 10, width: "100%" }}
            onClick={() => resume(c.id)}
          >
            <span className="truncate">{c.title || t("assistantUntitled")}</span>{" "}
            <span className="muted mono" style={{ fontSize: 11, whiteSpace: "nowrap" }}>
              {formatDate(c.updatedTs, i18n.language)}
            </span>
          </button>
        ))
      )}
    </div>
  );

  const threadView = (
    <div
      ref={scrollRef}
      className="assistant-thread"
      data-testid="assistant-thread"
    >
      {/* Drawer-only header: Recent chats + (once a thread exists) New chat. The
          workspace surfaces both elsewhere — history in its side rail, New chat
          in the chat header — so it needs no in-thread row. */}
      {variant === "drawer" && (
        <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
          <Button variant="ghost" className="sm" onClick={openHistory}>
            {t("assistantHistory")}
          </Button>
          {items.length > 0 && (
            <Button variant="ghost" className="sm" onClick={newChat}>
              {t("assistantNewChat")}
            </Button>
          )}
        </div>
      )}
      {items.length === 0 && <p className="muted">{t("assistantSubtitle")}</p>}
      {items.map((item, i) => {
        if (item.kind === "tool") {
          const link = item.link;
          const toolLabel = link?.label ? `${item.tool} · ${link.label}` : item.tool;
          const text =
            item.status === "running"
              ? t("assistantToolRunning", { tool: toolLabel })
              : item.status === "ok"
                ? t("assistantToolOk", { tool: toolLabel })
                : item.status === "refused"
                  ? t("assistantToolRefused", { tool: toolLabel })
                  : t("assistantToolError", { tool: toolLabel });
          // Per-record links the gateway returned, minus any the chip itself
          // already jumps to (so get_case isn't shown twice). A list filtered
          // by a customer keeps both: the customer chip and each row chip.
          const records = (item.links ?? []).filter(
            (l) => !(link && TYPE_TO_KIND[l.type] === link.kind && l.id === link.id),
          );
          return (
            <div
              key={i}
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 6,
                alignItems: "center",
                alignSelf: "flex-start",
              }}
            >
              {link ? (
                <button
                  type="button"
                  className={`pill ${TOOL_TONE[item.status]} mono`}
                  style={{
                    border:
                      item.status === "running"
                        ? "1px solid var(--line)"
                        : "1px solid transparent",
                  }}
                  onClick={() => openToolLink(link)}
                >
                  {text}
                </button>
              ) : (
                <span className={`pill ${TOOL_TONE[item.status]} mono`}>{text}</span>
              )}
              {records.map((rec, j) => (
                <button
                  key={j}
                  type="button"
                  className="pill blue chip-nav mono"
                  onClick={() => openRecord(rec)}
                  title={t("assistantOpenRecord", { ref: rec.ref || rec.label || rec.id })}
                >
                  {rec.ref || rec.label || rec.id}
                  <span className="chip-nav-arrow" aria-hidden="true">
                    ›
                  </span>
                </button>
              ))}
            </div>
          );
        }
        if (item.kind === "error") {
          return (
            <p key={i} className="note" style={{ color: "var(--red)" }}>
              {item.text}
            </p>
          );
        }
        const mine = item.kind === "user";
        return (
          <div key={i} className={`assistant-msg ${mine ? "user" : "assistant"}`}>
            {item.kind === "assistant" ? (
              <div className="assistant-md">
                {renderAssistantText(item.text)}
                {item.streaming && <span className="assistant-caret" aria-hidden="true" />}
              </div>
            ) : (
              item.text
            )}
          </div>
        );
      })}
      {busy && !items.some((it) => it.kind === "assistant" && it.streaming) && (
        <div className="assistant-typing" role="status" aria-label={t("assistantThinking")}>
          <span className="dot" />
          <span className="dot" />
          <span className="dot" />
        </div>
      )}
      {status === "closed" && (
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <span className="muted" style={{ fontSize: 12 }}>
            {t("assistantClosed")}
          </span>
          <Button variant="ghost" className="sm" onClick={reconnectNow}>
            {t("assistantReconnect")}
          </Button>
        </div>
      )}
    </div>
  );

  const assistantBody =
    config === null ? (
      <p className="muted">{t("assistantConnecting")}</p>
    ) : !config.available || status === "unavailable" ? (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="note">
          <IconSparkle />
          <span>{t("assistantUnavailable")}</span>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Button variant="ghost" className="sm" onClick={retryAvailability}>
            {t("assistantRetry")}
          </Button>
          {roles().includes("admin") && (
            <Button
              variant="ghost"
              className="sm"
              onClick={() => {
                navigate("assistant");
                onClose();
              }}
            >
              {t("assistantConfigure")}
            </Button>
          )}
        </div>
      </div>
    ) : variant === "drawer" && view === "history" ? (
      renderHistoryView(true)
    ) : (
      threadView
    );

  if (variant === "workspace") {
    return (
      <div className="assistant-workspace fill-shell" data-testid="assistant-workspace">
        <aside className="assistant-history-pane" aria-label={t("assistantHistory")}>
          {renderHistoryView(false)}
        </aside>
        <section className="assistant-chat-pane" aria-label={t("assistantTitle")}>
          <div className="assistant-chat-head">
            <div>
              {config?.model && <div className="drawer-kicker">{config.model}</div>}
              <div className="drawer-title">{t("assistantTitle")}</div>
              <div className="drawer-sub">{t("assistantDisclaimer")}</div>
            </div>
            {/* A clear, always-present way to start a fresh thread — the drawer's
                "New chat" only appears once a thread exists, which read as missing
                in the full-screen window. */}
            {config?.available && (
              <Button
                variant="secondary"
                className="sm assistant-newchat"
                onClick={newChat}
                title={t("assistantNewChat")}
              >
                <span aria-hidden="true">+</span>
                {t("assistantNewChat")}
              </Button>
            )}
          </div>
          <div className="assistant-chat-body">{assistantBody}</div>
          {config?.available && view === "thread" && (
            <div className="assistant-chat-composer">{composer}</div>
          )}
        </section>
        {confirmDialog}
      </div>
    );
  }

  return (
    <Drawer
      title={t("assistantTitle")}
      kicker={config?.model || undefined}
      subtitle={t("assistantDisclaimer")}
      width={560}
      onClose={onClose}
      footer={config?.available && view === "thread" ? composer : undefined}
      ariaLabel={t("assistantTitle")}
      modal={false}
    >
      {assistantBody}
      {confirmDialog}
    </Drawer>
  );
}

// --- deep-link inference (issue #137 / BF-10) ----------------------------------
// A tool chip names a record; turn it into a jump. Everything below is pure and
// derives the link from the frame's own args/summary — the model never supplies
// a route.

const LINK_OF: Record<RecordKind, { target: JumpTarget; route: Route }> = {
  customer: { target: "customers", route: "customers" },
  case: { target: "cases", route: "cases" },
  alert: { target: "alerts", route: "alerts" },
  transaction: { target: "transactions", route: "transactions" },
  watchlist: { target: "watchlist", route: "watchlist" },
  history: { target: "history", route: "history" },
};

// Where each gateway-emitted record link lands and how it hands off — mirrors the
// topbar GlobalSearch mapping (issue #197) so the assistant and search jump alike.
const PAGE_OF_TYPE: Record<SearchHitType, Route> = {
  customer: "customers",
  case: "cases",
  alert: "alerts",
  watchlist: "watchlist",
  transaction: "transactions",
  screening: "history",
};
const JUMP_OF_TYPE: Record<SearchHitType, JumpTarget> = {
  customer: "customers",
  case: "cases",
  alert: "alerts",
  watchlist: "watchlist",
  transaction: "transactions",
  screening: "historySubject",
};
// Bridge the server's search vocabulary to the chip's inferred-link kinds so a
// per-record link that duplicates the chip's own jump can be dropped.
const TYPE_TO_KIND: Record<SearchHitType, RecordKind> = {
  customer: "customer",
  case: "case",
  alert: "alert",
  watchlist: "watchlist",
  transaction: "transaction",
  screening: "history",
};

// A gateway-derived record link (issue #197) as a ToolLink, so the same record
// is clickable when the assistant cites it in prose — not only as an "Open" chip.
// Screening runs jump to History by subject name (their id is a run id), exactly
// like `openRecord`; every other type jumps by id.
function toolLinkFromAssistant(l: AssistantLink): ToolLink {
  const kind = TYPE_TO_KIND[l.type];
  if (l.type === "screening") {
    const subject = l.label ?? l.ref ?? l.id;
    return { kind, target: "historySubject", route: "history", id: subject, label: l.label ?? null, ref: l.ref ?? null };
  }
  return { kind, ...LINK_OF[kind], id: l.id, label: l.label ?? null, ref: l.ref ?? null };
}

const RECORD_KINDS: RecordKind[] = [
  "customer",
  "case",
  "alert",
  "transaction",
  "watchlist",
  "history",
];

const ID_KEYS: Record<RecordKind, string[]> = {
  customer: ["customerId", "customer_id", "customer"],
  case: ["caseId", "case_id", "case"],
  alert: ["alertId", "alert_id", "alert"],
  transaction: ["transactionId", "transaction_id", "txnId", "txn_id", "transaction", "txn"],
  watchlist: [
    "watchlistId",
    "watchlist_id",
    "watchlistEntryId",
    "watchlist_entry_id",
    "entryId",
    "entry_id",
    "watchlist",
    "entry",
  ],
  history: [
    "historyId",
    "history_id",
    "screeningRunId",
    "screening_run_id",
    "screeningId",
    "screening_id",
    "runId",
    "run_id",
    "history",
  ],
};

const LABEL_KEYS: Record<RecordKind, string[]> = {
  customer: ["customerLabel", "customerName", "customer_name", "label", "title", "name", "ref"],
  case: ["caseLabel", "caseRef", "case_ref", "label", "title", "ref", "subject", "subjectName"],
  alert: ["alertLabel", "alertRef", "alert_ref", "label", "title", "ref", "subject", "subjectName"],
  transaction: ["transactionLabel", "transactionRef", "transaction_ref", "txnRef", "label", "title", "ref"],
  watchlist: ["watchlistLabel", "entryLabel", "label", "title", "name", "ref"],
  history: ["historyLabel", "screeningRunLabel", "label", "title", "subject", "subjectName", "ref"],
};

function toolLinkFromFrame(
  tool: string,
  args?: Record<string, unknown>,
  summary?: Record<string, unknown>,
): ToolLink | null {
  const structured = structuredLink(summary) ?? structuredLink(args);
  if (structured) return structured;

  for (const kind of preferredKinds(tool)) {
    const id = firstText(summary, ID_KEYS[kind]) ?? firstText(args, ID_KEYS[kind]);
    if (!id) continue;
    return makeToolLink(kind, id, labelFor(kind, summary) ?? labelFor(kind, args) ?? id);
  }
  return null;
}

function mergeToolLink(
  existing: ToolLink | null,
  tool: string,
  summary?: Record<string, unknown>,
): ToolLink | null {
  const fromSummary = toolLinkFromFrame(tool, undefined, summary);
  if (fromSummary) return fromSummary;
  if (!existing) return null;
  const label = labelFor(existing.kind, summary);
  return label ? { ...existing, label } : existing;
}

function structuredLink(value: unknown): ToolLink | null {
  const obj = asRecord(value);
  if (!obj) return null;

  for (const key of ["record", "entity", "target", "link", "jump"]) {
    const nested = structuredLink(obj[key]);
    if (nested) return nested;
  }

  const kind = recordKind(
    firstText(obj, [
      "type",
      "entityType",
      "entity_type",
      "recordType",
      "record_type",
      "target",
      "jumpTarget",
      "jump_target",
      "kind",
    ]),
  );
  if (!kind) return null;

  const id =
    firstText(obj, [...ID_KEYS[kind], "id", ...(kind === "transaction" ? ["ref"] : [])]) ??
    null;
  if (!id) return null;
  return makeToolLink(kind, id, labelFor(kind, obj) ?? id);
}

function preferredKinds(tool: string): RecordKind[] {
  const canonical = canonicalText(tool);
  const preferred =
    canonical.includes("customer") ? "customer"
    : canonical.includes("alert") ? "alert"
    : canonical.includes("transaction") || canonical.includes("txn") ? "transaction"
    : canonical.includes("watchlist") ? "watchlist"
    : canonical.includes("history") || canonical.includes("screening") ? "history"
    : canonical.includes("case") ? "case"
    : null;
  return preferred ? [preferred, ...RECORD_KINDS.filter((k) => k !== preferred)] : RECORD_KINDS;
}

function makeToolLink(kind: RecordKind, id: string, label: string | null): ToolLink {
  return { kind, id, label, ...LINK_OF[kind] };
}

function labelFor(kind: RecordKind, value: unknown): string | null {
  return firstText(value, LABEL_KEYS[kind]);
}

function recordKind(value: string | null): RecordKind | null {
  if (!value) return null;
  const canonical = canonicalText(value);
  if (canonical === "customer" || canonical === "customers") return "customer";
  if (canonical === "case" || canonical === "cases") return "case";
  if (canonical === "alert" || canonical === "alerts") return "alert";
  if (canonical === "transaction" || canonical === "transactions" || canonical === "txn") {
    return "transaction";
  }
  if (
    canonical === "watchlist" ||
    canonical === "watchlist_entry" ||
    canonical === "watchlist_entries"
  ) {
    return "watchlist";
  }
  if (
    canonical === "history" ||
    canonical === "screening" ||
    canonical === "screening_run" ||
    canonical === "screening_runs"
  ) {
    return "history";
  }
  return null;
}

function firstText(value: unknown, keys: string[]): string | null {
  const obj = asRecord(value);
  if (!obj) return null;
  for (const key of keys) {
    const text = textValue(obj[key]);
    if (text) return text;
  }
  return null;
}

function textValue(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  return text || null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function canonicalText(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}
