import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listSanctionsLists = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({ listSanctionsLists }));

import type { ListInfo, ListsResponse } from "../api";
import {
  __resetListMetaCache,
  categoryTone,
  guessCategory,
  humanizeListCode,
  loadListMeta,
  resolveList,
} from "./listMeta";

const ROWS: ListInfo[] = [
  {
    name: "us_ofac_sdn",
    title: "OFAC SDN",
    category: "sanctions",
    description: "OFAC Specially Designated Nationals list.",
    meaning: "Asset freeze + transaction prohibition; escalate.",
    authority: "US Treasury",
  },
];

/** The #307/#310 endpoint shape: rows wrapped in a `ListsResponse` object. */
const RESPONSE: ListsResponse = { lists: ROWS, total: ROWS.length, coverageVerified: true };

beforeEach(() => {
  __resetListMetaCache();
  listSanctionsLists.mockReset();
  listSanctionsLists.mockResolvedValue(RESPONSE);
});
afterEach(() => __resetListMetaCache());

describe("category helpers", () => {
  it("maps categories to tones (sanctions/wanted red, pep amber, regulatory blue)", () => {
    expect(categoryTone("sanctions")).toBe("red");
    expect(categoryTone("wanted")).toBe("red");
    expect(categoryTone("pep")).toBe("amber");
    expect(categoryTone("regulatory")).toBe("blue");
    expect(categoryTone("adverse_media")).toBe("purple");
    expect(categoryTone("other")).toBe("gray");
  });

  it("humanizes snake_case codes", () => {
    expect(humanizeListCode("us_ofac_sdn")).toBe("Us Ofac Sdn");
    expect(humanizeListCode("demo_local_blacklist")).toBe("Demo Local Blacklist");
  });

  it("guesses a sensible category for an unknown code", () => {
    expect(guessCategory("us_ofac_sdn")).toBe("sanctions");
    expect(guessCategory("eu_fsf")).toBe("sanctions");
    expect(guessCategory("interpol_red_notice_wanted")).toBe("wanted");
    expect(guessCategory("everypolitician_pep")).toBe("pep");
    expect(guessCategory("random_dataset")).toBe("other");
  });
});

describe("resolveList", () => {
  it("returns real metadata when the code is known", () => {
    const meta = new Map(ROWS.map((r) => [r.name, r]));
    const r = resolveList("us_ofac_sdn", meta);
    expect(r.known).toBe(true);
    expect(r.title).toBe("OFAC SDN");
    expect(r.tone).toBe("red");
    expect(r.meaning).toMatch(/escalate/i);
  });

  it("falls back to a humanized name + guessed category when unknown", () => {
    const r = resolveList("gb_fcdo_sanctions", new Map());
    expect(r.known).toBe(false);
    expect(r.title).toBe("Gb Fcdo Sanctions");
    expect(r.category).toBe("sanctions");
    expect(r.tone).toBe("red");
  });

  it("falls back the same way when metadata has not loaded (null)", () => {
    const r = resolveList("eu_fsf", null);
    expect(r.known).toBe(false);
    expect(r.title).toBe("Eu Fsf");
  });
});

describe("loadListMeta cache", () => {
  it("fetches once and caches across calls", async () => {
    const a = await loadListMeta();
    const b = await loadListMeta();
    expect(a).toBe(b);
    expect(a.get("us_ofac_sdn")?.title).toBe("OFAC SDN");
    expect(listSanctionsLists).toHaveBeenCalledTimes(1);
  });

  it("degrades to an empty map (never throws) when the endpoint rejects", async () => {
    __resetListMetaCache();
    listSanctionsLists.mockRejectedValue(new Error("Gateway 503"));
    const m = await loadListMeta();
    expect(m.size).toBe(0);
  });
});
