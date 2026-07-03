import { describe, expect, it } from "vitest";
import { linkifyRefs, type RefSegment } from "./assistantLinks";

type L = { id: string; label: string | null; ref?: string | null };
const caseLink: L = { id: "c1", label: "CASE-1" };
const case12: L = { id: "c12", label: "CASE-12" };
const custLink: L = { id: "cu2", label: "CUST-2" };

function refOf(seg: RefSegment<L>): string | null {
  return typeof seg === "string" ? null : seg.ref;
}

describe("linkifyRefs", () => {
  it("returns the text untouched when there are no links", () => {
    expect(linkifyRefs("nothing to link here", [])).toEqual(["nothing to link here"]);
  });

  it("returns an empty list for empty text", () => {
    expect(linkifyRefs("", [caseLink])).toEqual([]);
  });

  it("wraps a known label and keeps the surrounding text", () => {
    const segs = linkifyRefs("See CASE-1 for details.", [caseLink]);
    expect(segs).toEqual(["See ", { ref: "CASE-1", link: caseLink }, " for details."]);
  });

  it("links multiple distinct labels across one answer", () => {
    const segs = linkifyRefs("CASE-1 relates to CUST-2.", [caseLink, custLink]);
    expect(segs.filter((s) => typeof s !== "string").map(refOf)).toEqual(["CASE-1", "CUST-2"]);
  });

  it("does not match a short label inside a longer token", () => {
    // CASE-1 is known but CASE-12 is not — the text must stay plain.
    expect(linkifyRefs("Look at CASE-12 please", [caseLink])).toEqual(["Look at CASE-12 please"]);
  });

  it("prefers the exact longer label when both are known", () => {
    const segs = linkifyRefs("CASE-12 supersedes CASE-1", [caseLink, case12]);
    expect(segs.filter((s) => typeof s !== "string").map(refOf)).toEqual(["CASE-12", "CASE-1"]);
  });

  it("only links labels the assistant actually returned", () => {
    expect(linkifyRefs("Maybe CUST-9 is involved", [caseLink])).toEqual(["Maybe CUST-9 is involved"]);
  });

  it("ignores null and 1–2 char labels", () => {
    const noisy: L[] = [
      { id: "x", label: null },
      { id: "y", label: "AB" },
    ];
    expect(linkifyRefs("AB and a null label", noisy)).toEqual(["AB and a null label"]);
  });

  it("links a record by its structured ref, not only its name", () => {
    // A listed row carries a name as its label and the citable ref separately.
    const byRef: L = { id: "c9", label: "Acme Trading", ref: "CASE-9" };
    expect(linkifyRefs("Per CASE-9, escalate it.", [byRef])).toEqual([
      "Per ",
      { ref: "CASE-9", link: byRef },
      ", escalate it.",
    ]);
  });

  it("links a record by either its ref or its name", () => {
    const rec: L = { id: "cu3", label: "Acme Trading", ref: "CUST-3" };
    const segs = linkifyRefs("Acme Trading is CUST-3.", [rec]);
    expect(segs.filter((s) => typeof s !== "string").map(refOf)).toEqual([
      "Acme Trading",
      "CUST-3",
    ]);
  });
});
