import { describe, expect, it } from "vitest";

import { DOCS } from "./docs.generated";
import {
  PUBLISHED_DOC_SLUGS,
  PUBLISHED_DIR_PREFIXES,
  isPublishedDoc,
} from "../../scripts/published-docs.mjs";

// Structural gate (issue #332): the generated docs bundle ships inside the
// analyst-ui image, so any doc inlined here is publicly readable. The publish
// policy is an explicit ALLOW-LIST (default-deny) in scripts/published-docs.mjs.
// This test enforces it from the other side: every slug that actually made it
// into the shipped bundle MUST be one the allow-list approves. A new internal
// audit / tracking / launch note that leaks in — by any path, not just the ones
// we thought to deny — fails this test, because its slug won't be allow-listed.

describe("generated docs bundle ships only allow-listed docs (#332)", () => {
  const slugs = DOCS.map((d) => d.slug);

  it("every shipped slug is on the published allow-list", () => {
    const notAllowed = slugs.filter((slug) => !isPublishedDoc(slug));
    expect(
      notAllowed,
      `non-published docs leaked into the bundle: ${notAllowed.join(", ")}`,
    ).toEqual([]);
  });

  it("ships none of the known internal audit/tracking docs (defense in depth)", () => {
    const internal = [
      "AUDIT_CONSOLIDATION",
      "BROKEN_FLOWS",
      "CODEBASE_DEEP_DIVE_AUDIT",
      "QA_UI_TEST_PLAN",
      "UI_CLICK_GLOSSARY",
      "UX_REVIEW",
      "UX_REVIEW_E2E",
      "WORK_TRACKING",
    ];
    const present = new Set(slugs);
    for (const slug of internal) {
      expect(present.has(slug), `internal doc leaked into the bundle: ${slug}`).toBe(false);
    }
  });

  it("ships no engineering/ or specs/ docs", () => {
    const leaked = slugs.filter((s) => s.startsWith("engineering/") || s.startsWith("specs/"));
    expect(leaked, `internal-dir docs leaked: ${leaked.join(", ")}`).toEqual([]);
  });

  it("still inlines the published docs the app + README rely on", () => {
    const present = new Set(slugs);
    for (const slug of PUBLISHED_DOC_SLUGS) {
      // The allow-list names docs that exist in the repo; each must be present.
      expect(present.has(slug), `published doc missing from the bundle: ${slug}`).toBe(true);
    }
    // ...and at least one ADR (the Docs viewer's architecture-decisions group).
    const adrPrefix = PUBLISHED_DIR_PREFIXES[0];
    expect(slugs.some((s) => s.startsWith(adrPrefix))).toBe(true);
  });
});
