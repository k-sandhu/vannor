import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the auth module so api.screen attaches a predictable bearer token.
vi.mock("./auth", () => ({ freshToken: vi.fn(async () => "tok-123") }));

import { listAlerts, listCases, listHistory, screen } from "./api";

describe("api.screen", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("POSTs to /api/screen with a bearer token and returns the parsed body", async () => {
    const body = {
      dataset: "all",
      total: 1,
      hits: [
        { id: "x", caption: "X", schema: "Person", score: 1, match: true, datasets: ["d"], topics: [] },
      ],
    };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await screen({ name: "X" });

    expect(res.total).toBe(1);
    const [url, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/screen");
    expect((opts.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
    expect(JSON.parse(opts.body as string)).toEqual({ name: "X" });
  });

  it("throws with the status code on a non-OK response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, text: async () => "unauthorized" })),
    );
    await expect(screen({ name: "X" })).rejects.toThrow(/401/);
  });
});

describe("api list filters", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("serializes server-backed subject searches for history, cases and alerts", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => [],
      text: async () => "[]",
    }));
    vi.stubGlobal("fetch", fetchMock);

    await listHistory({ q: "harbor" });
    await listCases({ q: "harbor", status: "open" });
    await listAlerts({ q: "harbor", status: "open" });

    const urls = fetchMock.mock.calls.map(([url]) => new URL(url as string, "http://ui.test"));
    expect(urls.map((url) => url.pathname)).toEqual(["/api/history", "/api/cases", "/api/alerts"]);
    expect(urls[0].searchParams.get("limit")).toBe("200");
    for (const url of urls) expect(url.searchParams.get("q")).toBe("harbor");
    expect(urls[1].searchParams.get("status")).toBe("open");
    expect(urls[2].searchParams.get("status")).toBe("open");
  });
});
