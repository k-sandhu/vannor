import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Guards that the committed docs bundle (docs.generated.ts) matches the repo's
// docs/ folder — mirrors the gateway's Alembic migration-drift guard. Skips when
// docs/ isn't present (the analyst-ui Docker build/test context), where the
// committed snapshot is authoritative. Run `npm run gen:docs` to refresh.
const DOCS_DIR = resolve(process.cwd(), "..", "..", "docs");
const SCRIPT = resolve(process.cwd(), "scripts", "gen-docs.mjs");

describe("docs bundle", () => {
  it.skipIf(!existsSync(DOCS_DIR))("is in sync with docs/ (run npm run gen:docs)", () => {
    // `--check` exits non-zero (throwing here) when the bundle is stale.
    expect(() => execFileSync("node", [SCRIPT, "--check"], { stdio: "pipe" })).not.toThrow();
  });
});
