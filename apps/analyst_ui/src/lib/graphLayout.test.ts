import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "../api";
import { layoutGraph } from "./graphLayout";

function cust(id: string): GraphNode {
  return { id, kind: "customer", label: id, degree: 0, flags: [], sanctioned: false };
}
function cp(id: string): GraphNode {
  return { id, kind: "counterparty", label: id, degree: 0, flags: [], sanctioned: false };
}
function edge(a: string, b: string): GraphEdge {
  return { source: a, target: b, txnCount: 1, totalAmount: 1, currencies: [], txnRefs: [], flagged: false, lastTs: 0 };
}

const OPTS = { width: 760, height: 520 };

describe("layoutGraph", () => {
  it("returns no positions for an empty graph", () => {
    expect(layoutGraph([], [], OPTS).size).toBe(0);
  });

  it("centres a single node", () => {
    const pos = layoutGraph([cust("a")], [], OPTS);
    expect(pos.get("a")).toEqual({ x: 380, y: 260 });
  });

  it("places a position for every node", () => {
    const nodes = [cust("c1"), cust("c2"), cust("c3"), cp("hub")];
    const edges = [edge("c1", "hub"), edge("c2", "hub"), edge("c3", "hub")];
    const pos = layoutGraph(nodes, edges, OPTS);
    expect(pos.size).toBe(4);
    nodes.forEach((n) => {
      const p = pos.get(n.id)!;
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    });
  });

  it("puts the highest-degree node (the funnel hub) at the centre", () => {
    const nodes = [cust("c1"), cust("c2"), cust("c3"), cp("hub")];
    const edges = [edge("c1", "hub"), edge("c2", "hub"), edge("c3", "hub")];
    const pos = layoutGraph(nodes, edges, OPTS);
    expect(pos.get("hub")).toEqual({ x: 380, y: 260 });
  });

  it("honours an explicit ego centre", () => {
    const nodes = [cust("c1"), cp("a"), cp("b")];
    const edges = [edge("c1", "a"), edge("c1", "b")];
    const pos = layoutGraph(nodes, edges, { ...OPTS, center: "c1" });
    expect(pos.get("c1")).toEqual({ x: 380, y: 260 });
  });

  it("is deterministic — same input, same output", () => {
    const nodes = [cust("c1"), cust("c2"), cp("hub")];
    const edges = [edge("c1", "hub"), edge("c2", "hub")];
    const a = layoutGraph(nodes, edges, OPTS);
    const b = layoutGraph(nodes, edges, OPTS);
    for (const id of ["c1", "c2", "hub"]) expect(a.get(id)).toEqual(b.get(id));
  });
});
