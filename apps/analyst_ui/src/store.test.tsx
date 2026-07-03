import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { CaseRecord, HistoryEntry } from "./types";
import type { CreateCaseBody } from "./api";

// In-memory fake of the gateway API.
const db: { cases: CaseRecord[]; history: HistoryEntry[] } = { cases: [], history: [] };

vi.mock("./api", () => ({
  listHistory: vi.fn(async () => db.history),
  listCases: vi.fn(async () => db.cases),
  getAnalytics: vi.fn(async () => ({
    screens: db.history.length,
    totalCandidates: 0,
    openCases: db.cases.filter((c) => c.status === "open").length,
    highRisk: 0,
    riskDistribution: { high: 0, medium: 0, low: 0 },
    casesByStatus: {},
    activity: [],
  })),
  createCase: vi.fn(async (body: CreateCaseBody) => {
    const c: CaseRecord = {
      id: "c" + (db.cases.length + 1),
      ref: `CASE-000${db.cases.length + 1}`,
      createdTs: 1,
      updatedTs: 1,
      subjectName: body.subjectQuery.name,
      subjectQuery: body.subjectQuery,
      entityId: body.entityId,
      entityCaption: body.entityCaption,
      entitySchema: body.entitySchema,
      score: body.score,
      risk: "high",
      datasets: body.datasets,
      topics: body.topics,
      status: "open",
      assignee: "analyst1",
      openedBy: "analyst1",
      notes: [],
      events: [],
      allowedTargets: ["in_review", "escalated", "confirmed", "cleared"],
    };
    db.cases = [c, ...db.cases];
    return c;
  }),
  setCaseStatusApi: vi.fn(async (id: string, status: string) => {
    const c = { ...db.cases.find((x) => x.id === id)! };
    c.status = status as CaseRecord["status"];
    c.notes = [...c.notes, { ts: 2, author: "analyst1", text: `__status__:${status}` }];
    db.cases = db.cases.map((x) => (x.id === id ? c : x));
    return c;
  }),
  addCaseNoteApi: vi.fn(async (id: string, text: string) => {
    const c = { ...db.cases.find((x) => x.id === id)! };
    c.notes = [...c.notes, { ts: 3, author: "analyst1", text }];
    db.cases = db.cases.map((x) => (x.id === id ? c : x));
    return c;
  }),
}));

import { StoreProvider, useStore } from "./store";

const wrapper = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;
const HIT = {
  id: "e1",
  caption: "Demo Watchlist Person",
  schema: "Person",
  score: 0.95,
  match: true,
  datasets: ["demo_local_blacklist"],
  topics: ["sanction"],
};

async function mountStore() {
  const { result } = renderHook(() => useStore(), { wrapper });
  await waitFor(() => expect(result.current.loading).toBe(false));
  return result;
}

describe("server-backed store", () => {
  beforeEach(() => {
    db.cases = [];
    db.history = [];
    localStorage.clear();
  });

  it("loads data from the gateway on mount", async () => {
    const result = await mountStore();
    expect(result.current.error).toBeNull();
    expect(result.current.analytics).not.toBeNull();
  });

  it("opens a case via the API and finds it by entity", async () => {
    const result = await mountStore();
    let ref = "";
    await act(async () => {
      ref = (await result.current.openCase({ hit: HIT, query: { name: "Demo Watchlist Person" } })).ref;
    });
    expect(ref).toBe("CASE-0001");
    await waitFor(() => expect(result.current.cases).toHaveLength(1));
    expect(result.current.caseForEntity("e1")?.ref).toBe("CASE-0001");
  });

  it("transitions status and records it in the decision log", async () => {
    const result = await mountStore();
    let id = "";
    await act(async () => {
      id = (await result.current.openCase({ hit: HIT, query: { name: "X" } })).id;
    });
    await act(async () => {
      await result.current.setCaseStatus(id, "escalated");
    });
    const c = result.current.cases.find((x) => x.id === id)!;
    expect(c.status).toBe("escalated");
    expect(c.notes.at(-1)?.text).toBe("__status__:escalated");
  });

  it("persists settings locally", async () => {
    const result = await mountStore();
    act(() => result.current.updateSettings({ defaultLimit: 25 }));
    expect(result.current.settings.defaultLimit).toBe(25);
    expect(JSON.parse(localStorage.getItem("aml.analyst.settings.v1")!).defaultLimit).toBe(25);
  });

  it("updateSettings preserves keys written by other writers (lang, issue #361)", async () => {
    const result = await mountStore();
    // lib/lang.ts persists `lang` into the SAME blob outside this store (via
    // i18next's languageChanged). A later updateSettings must merge over the
    // persisted blob — serializing only the store's mounted state would
    // silently revert the analyst's language on next reload.
    const key = "aml.analyst.settings.v1";
    const current = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...current, lang: "ar" }));

    act(() => result.current.updateSettings({ defaultLimit: 30 }));

    const blob = JSON.parse(localStorage.getItem(key)!);
    expect(blob.defaultLimit).toBe(30);
    expect(blob.lang).toBe("ar"); // survived the store write
  });

  it("stamps lastLoaded after a successful load and bumps it on refresh", async () => {
    const before = Date.now();
    const result = await mountStore();
    expect(result.current.lastLoaded).not.toBeNull();
    expect(result.current.lastLoaded!).toBeGreaterThanOrEqual(before);

    const first = result.current.lastLoaded!;
    await new Promise((r) => setTimeout(r, 2));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.lastLoaded!).toBeGreaterThanOrEqual(first);
  });
});
