import { describe, expect, it } from "vitest";
import {
  categoryLabelKey,
  filterDocs,
  findDoc,
  groupDocs,
  rewriteDocLinks,
  type GeneratedDoc,
} from "./docs";

const DOCS: GeneratedDoc[] = [
  { slug: "specs/watchlist", path: "specs/watchlist.md", title: "Watchlist", category: "specs", body: "" },
  { slug: "ARCHITECTURE", path: "ARCHITECTURE.md", title: "Architecture", category: "General", body: "" },
  {
    slug: "architecture/decisions/0005-minio",
    path: "architecture/decisions/0005-minio.md",
    title: "ADR 5",
    category: "architecture",
    body: "",
  },
  {
    slug: "architecture/decisions/0006-alembic",
    path: "architecture/decisions/0006-alembic.md",
    title: "ADR 6",
    category: "architecture",
    body: "",
  },
];

describe("groupDocs", () => {
  it("orders categories General → architecture → engineering → specs", () => {
    const groups = groupDocs(DOCS);
    expect(groups.map((g) => g.category)).toEqual(["General", "architecture", "specs"]);
    expect(groups[1].docs).toHaveLength(2);
  });
});

describe("findDoc / filterDocs", () => {
  it("finds by slug", () => {
    expect(findDoc("ARCHITECTURE", DOCS)?.title).toBe("Architecture");
    expect(findDoc("nope", DOCS)).toBeUndefined();
  });

  it("filters case-insensitively over title and path", () => {
    expect(filterDocs("adr", DOCS)).toHaveLength(2); // matches titles "ADR 5"/"ADR 6"
    expect(filterDocs("minio", DOCS)).toHaveLength(1); // path match only
    expect(filterDocs("", DOCS)).toHaveLength(DOCS.length);
  });
});

describe("rewriteDocLinks", () => {
  it("rewrites a relative .md link that resolves to a bundled doc", () => {
    const body = "See [ADR 6](0006-alembic.md) for details.";
    const out = rewriteDocLinks(body, "architecture/decisions/0005-minio.md", DOCS);
    expect(out).toBe("See [ADR 6](#/docs?doc=architecture%2Fdecisions%2F0006-alembic) for details.");
  });

  it("resolves ../ paths and drops in-doc anchors", () => {
    const body = "Up to [arch](../../ARCHITECTURE.md#intro).";
    const out = rewriteDocLinks(body, "architecture/decisions/0005-minio.md", DOCS);
    expect(out).toBe("Up to [arch](#/docs?doc=ARCHITECTURE).");
  });

  it("leaves unknown .md links and non-md links untouched", () => {
    const body = "[contract](../AGENTS.md) and [site](https://example.com) and `code.md`";
    const out = rewriteDocLinks(body, "ARCHITECTURE.md", DOCS);
    expect(out).toBe(body);
  });
});

describe("categoryLabelKey", () => {
  it("maps known categories and returns empty for unknown", () => {
    expect(categoryLabelKey("General")).toBe("docsCategoryGeneral");
    expect(categoryLabelKey("architecture")).toBe("docsCategoryArchitecture");
    expect(categoryLabelKey("mystery")).toBe("");
  });
});
