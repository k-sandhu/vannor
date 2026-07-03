// SPDX-License-Identifier: Apache-2.0
// The EXPLICIT allow-list of docs/ files that may ship in the published
// analyst-ui bundle (src/content/docs.generated.ts). This is a default-DENY
// policy: a Markdown file under docs/ is WITHHELD from the public image unless
// its slug is named here on purpose. New internal audit / tracking / QA / launch
// notes therefore cannot leak into the shipped bundle by omission — adding a
// doc to docs/ does not publish it (issue #332).
//
// Shared by scripts/gen-docs.mjs (which inlines ONLY these) and the
// docs.generated exclusion test (which asserts every shipped slug is allowed),
// so the publish policy has a single source of truth.

/**
 * Root-level docs (slug = filename without the .md extension) approved for the
 * public bundle. These are the operator/architecture references the analyst UI
 * Docs page and the README link to.
 */
export const PUBLISHED_DOC_SLUGS = new Set([
  "ARCHITECTURE",
  "DEPLOYMENT",
  "FEATURE_CHECKLIST",
  "INTEGRATION",
  "KNOWN_LIMITATIONS",
  "LICENSING",
  "RUNBOOK",
  "SCOPE_COVERAGE",
]);

/** Whole subtrees approved for the public bundle (every Architecture Decision Record). */
export const PUBLISHED_DIR_PREFIXES = ["architecture/decisions/"];

/**
 * True only for docs explicitly approved to ship in docs.generated.ts.
 * @param {string} slug path under docs/ without the .md extension (forward-slashed)
 */
export function isPublishedDoc(slug) {
  return (
    PUBLISHED_DOC_SLUGS.has(slug) ||
    PUBLISHED_DIR_PREFIXES.some((prefix) => slug.startsWith(prefix))
  );
}
