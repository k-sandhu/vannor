import type { GraphEdge, GraphNode } from "../api";

export interface Point {
  x: number;
  y: number;
}

export interface LayoutOptions {
  width: number;
  height: number;
  /** Focal node id (the ego centre). When absent, the highest-degree node is
   *  used so a funnel's shared counterparty sits in the middle. */
  center?: string | null;
  /** Distance between concentric BFS rings (px). */
  ringGap?: number;
}

/** Deterministic radial layout for the link-analysis graph (no physics, no
 *  dependency). The focal node sits at the centre; every other node is placed on
 *  a ring at its BFS distance from the focal, evenly spread by angle. This gives
 *  a clean hub-and-spoke picture that reads a funnel (one shared counterparty,
 *  many accounts around it) at a glance. Pure + deterministic (nodes sorted by
 *  id) so the same graph always renders the same way and it is unit-testable. */
export function layoutGraph(
  nodes: GraphNode[],
  edges: GraphEdge[],
  opts: LayoutOptions,
): Map<string, Point> {
  const positions = new Map<string, Point>();
  if (nodes.length === 0) return positions;

  const cx = opts.width / 2;
  const cy = opts.height / 2;
  const ringGap = opts.ringGap ?? 120;

  // Single node — drop it in the middle.
  if (nodes.length === 1) {
    positions.set(nodes[0].id, { x: cx, y: cy });
    return positions;
  }

  const ids = nodes.map((n) => n.id);
  const idSet = new Set(ids);

  // Adjacency restricted to the rendered nodes.
  const adj = new Map<string, string[]>();
  for (const id of ids) adj.set(id, []);
  for (const e of edges) {
    if (!idSet.has(e.source) || !idSet.has(e.target)) continue;
    adj.get(e.source)!.push(e.target);
    adj.get(e.target)!.push(e.source);
  }

  // Focal: the explicit centre, else the highest-degree node (ties → lowest id).
  const degree = (id: string) => adj.get(id)?.length ?? 0;
  const focal =
    opts.center && idSet.has(opts.center)
      ? opts.center
      : [...ids].sort((a, b) => degree(b) - degree(a) || (a < b ? -1 : 1))[0];

  // BFS distance from the focal.
  const dist = new Map<string, number>([[focal, 0]]);
  const queue = [focal];
  while (queue.length) {
    const node = queue.shift()!;
    const d = dist.get(node)!;
    for (const nb of (adj.get(node) ?? []).slice().sort()) {
      if (!dist.has(nb)) {
        dist.set(nb, d + 1);
        queue.push(nb);
      }
    }
  }

  // Group by ring; nodes unreachable from the focal (disconnected within the
  // rendered set) sit on an outer ring so they are still visible.
  const maxDist = Math.max(0, ...[...dist.values()]);
  const rings = new Map<number, string[]>();
  for (const id of ids) {
    const d = dist.has(id) ? dist.get(id)! : maxDist + 1;
    if (!rings.has(d)) rings.set(d, []);
    rings.get(d)!.push(id);
  }

  for (const [d, ringIds] of [...rings.entries()].sort((a, b) => a[0] - b[0])) {
    ringIds.sort();
    if (d === 0) {
      positions.set(ringIds[0], { x: cx, y: cy });
      // Any other zero-distance nodes (shouldn't happen) fall through to a ring.
      ringIds.slice(1).forEach((id, i) => {
        const a = (2 * Math.PI * i) / Math.max(1, ringIds.length - 1);
        positions.set(id, { x: cx + 40 * Math.cos(a), y: cy + 40 * Math.sin(a) });
      });
      continue;
    }
    const r = ringGap * d;
    // Offset alternate rings so spokes don't overlap radially.
    const offset = d % 2 === 0 ? Math.PI / ringIds.length : 0;
    ringIds.forEach((id, i) => {
      const angle = offset + (2 * Math.PI * i) / ringIds.length;
      positions.set(id, { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
    });
  }

  return positions;
}
