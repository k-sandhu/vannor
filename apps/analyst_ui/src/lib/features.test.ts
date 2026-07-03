import { describe, expect, it } from "vitest";
import { parseFeatureChecklist, stripInlineMarkdown } from "./features";

const SAMPLE = `# Feature Checklist

**Tracking.** Last reviewed: 2026-06-18. Living document.

## Legend
- \`- [x]\` ✅ **Implemented** and exercised by tests.
- \`- [ ]\` … 🟡 **Partial** — a subset is built.
- \`- [ ]\` … ⬜ **Planned** — not built.

## Status at a glance

| Proposal module | Status | Summary |
|---|---|---|
| A. Integration Hub ("The Hub") | 🟡 Partial | Gateway proxy + history. |
| F. Identity & Security | 🟢 Strong | Keycloak SSO, 5 roles. |
| Z. Future Module | ⬜ Planned | Nothing yet. |

## Scope of Work

### B. AML Functional Scope
- [x] ✅ **Sanctions & PEP Screening** — real-time. *(gateway \`/screen\`)*
- [ ] 🟡 PEP detection — surfaced via topics.
- [ ] ⬜ STR generation.

### D. Integration Requirements
- [ ] ⬜ Core Banking System integration.

## Coverage by proposal phase
- **Phase 1:** 🟡 largely delivered — not a checkbox item.
`;

describe("parseFeatureChecklist", () => {
  const parsed = parseFeatureChecklist(SAMPLE);

  it("extracts the Last reviewed date", () => {
    expect(parsed.reviewed).toBe("2026-06-18");
  });

  it("parses the status-at-a-glance modules with a classified kind", () => {
    expect(parsed.modules).toHaveLength(3);
    expect(parsed.modules[0]).toMatchObject({
      module: 'A. Integration Hub ("The Hub")',
      statusKind: "partial",
    });
    expect(parsed.modules[1].statusKind).toBe("done"); // 🟢 Strong
    expect(parsed.modules[2].statusKind).toBe("planned"); // ⬜ Planned
    // Summary is plain text (markdown stripped).
    expect(parsed.modules[0].summary).toBe("Gateway proxy + history.");
  });

  it("classifies checklist items by their emoji and groups by section", () => {
    expect(parsed.counts).toEqual({ done: 1, partial: 1, planned: 2, total: 4 });
    const screening = parsed.items.find((i) => i.text.includes("Sanctions & PEP Screening"));
    expect(screening?.status).toBe("done");
    expect(screening?.section).toBe("B. AML Functional Scope");
    // The leading status emoji is stripped, the rest of the markdown is kept.
    expect(screening?.text.startsWith("**Sanctions")).toBe(true);
  });

  it("ignores legend lines and non-checkbox bullets", () => {
    // The legend uses `- [x]` inside backticks — not real items.
    expect(parsed.items.every((i) => !i.text.includes("Implemented"))).toBe(true);
    // The phase bullet is not a checkbox.
    expect(parsed.items.every((i) => !i.text.includes("largely delivered"))).toBe(true);
    expect(parsed.items).toHaveLength(4);
  });

  it("survives a doc with no checklist or table", () => {
    const parsedEmpty = parseFeatureChecklist("# Title\n\nJust prose, no items.\n");
    expect(parsedEmpty.items).toHaveLength(0);
    expect(parsedEmpty.modules).toHaveLength(0);
    expect(parsedEmpty.counts.total).toBe(0);
  });
});

describe("stripInlineMarkdown", () => {
  it("unwraps links and removes emphasis/code markers", () => {
    expect(stripInlineMarkdown("**Bold** and `code` and [link](http://x)")).toBe(
      "Bold and code and link",
    );
  });
});
