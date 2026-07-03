import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  findNetworkPath,
  getCustomerNetwork,
  getNetworkDetail,
  getNetworkOverview,
  type GraphEdge,
  type GraphNode,
  type NetworkGraph,
  type NetworkOverview,
  type NetworkPath,
  type NetworkSummary,
} from "../api";
import { DataState } from "../components/DataState";
import { IconNetwork } from "../components/icons";
import { Button, Card, EmptyState, KpiCard, SectionHeader, Segmented } from "../components/ui";
import { layoutGraph } from "../lib/graphLayout";
import { clearJump, jumpTo, peekJump } from "../lib/jump";
import { hashParam, setHashParams } from "../lib/route";
import { useRouter } from "../router";

const W = 760;
const H = 520;
const RISK_PILL: Record<string, string> = { high: "red", medium: "amber", low: "green" };
const RISK_FILL: Record<string, string> = {
  high: "var(--red)",
  medium: "var(--amber)",
  low: "var(--green)",
};

/** Colour a customer node by its CDD risk band; counterparties are neutral
 *  (red when sanctioned). All via tokens so both themes work. */
function nodeFill(node: GraphNode): string {
  if (node.kind === "counterparty") {
    return node.sanctioned ? "var(--red)" : "var(--ink-3)";
  }
  return RISK_FILL[node.risk ?? ""] ?? "var(--ink-3)";
}

export function Network() {
  const { t } = useTranslation();
  const { navigate } = useRouter();

  const [overview, setOverview] = useState<NetworkOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [graph, setGraph] = useState<NetworkGraph | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  // What is currently mapped — a whole network or a customer's ego.
  const [view, setView] = useState<{ kind: "network"; id: string } | { kind: "customer"; id: string } | null>(null);
  const [depth, setDepth] = useState(2);

  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
  const [pathFrom, setPathFrom] = useState("");
  const [pathTo, setPathTo] = useState("");
  const [path, setPath] = useState<NetworkPath | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setOverview(await getNetworkOverview());
    } catch (e) {
      setError(e instanceof Error ? e.message : t("networkError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const loadNetwork = useCallback(
    async (id: string) => {
      setView({ kind: "network", id });
      setHashParams({ net: id, customer: null });
      setGraphLoading(true);
      setGraphError(null);
      setSelectedNode(null);
      setPath(null);
      try {
        setGraph(await getNetworkDetail(id));
      } catch (e) {
        setGraphError(e instanceof Error ? e.message : t("networkError"));
      } finally {
        setGraphLoading(false);
      }
    },
    [t],
  );

  const loadCustomer = useCallback(
    async (id: string, d: number) => {
      setView({ kind: "customer", id });
      setHashParams({ customer: id, net: null });
      setGraphLoading(true);
      setGraphError(null);
      setSelectedNode(null);
      setPath(null);
      try {
        setGraph(await getCustomerNetwork(id, d));
      } catch (e) {
        setGraphError(e instanceof Error ? e.message : t("networkError"));
      } finally {
        setGraphLoading(false);
      }
    },
    [t],
  );

  // Initial load: overview + restore any network/customer from the hash or a
  // one-shot jump handed off from another screen (e.g. the customer profile).
  const mounted = useRef(false);
  useEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    void loadOverview();
    const jumped = peekJump("network");
    if (jumped) clearJump("network");
    const customer = jumped?.id || hashParam("customer");
    const net = hashParam("net");
    if (customer) void loadCustomer(customer, depth);
    else if (net) void loadNetwork(net);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const positions = useMemo(
    () => (graph ? layoutGraph(graph.nodes, graph.edges, { width: W, height: H, center: graph.center }) : new Map()),
    [graph],
  );
  const nodeById = useMemo(() => {
    const m = new Map<string, GraphNode>();
    graph?.nodes.forEach((n) => m.set(n.id, n));
    return m;
  }, [graph]);
  const customerNodes = useMemo(
    () => (graph?.nodes ?? []).filter((n) => n.kind === "customer"),
    [graph],
  );
  // The node ids and edges on the current shortest path (for highlighting).
  const pathNodeIds = useMemo(
    () => new Set((path?.found ? path.nodes : []).map((n) => n.id)),
    [path],
  );
  const pathEdgeKeys = useMemo(() => {
    const keys = new Set<string>();
    if (path?.found) {
      for (let i = 0; i < path.nodes.length - 1; i++) {
        keys.add([path.nodes[i].id, path.nodes[i + 1].id].sort().join("|"));
      }
    }
    return keys;
  }, [path]);

  function onNodeClick(node: GraphNode) {
    setSelectedNode(node);
    if (node.kind === "customer") void loadCustomer(node.id, depth);
  }

  async function tracePath() {
    if (!pathFrom || !pathTo) return;
    try {
      setPath(await findNetworkPath(pathFrom, pathTo));
    } catch (e) {
      setGraphError(e instanceof Error ? e.message : t("networkError"));
    }
  }

  function changeDepth(d: number) {
    setDepth(d);
    if (view?.kind === "customer") void loadCustomer(view.id, d);
  }

  const summary = graph?.summary ?? null;

  return (
    <div className="fill-host">
      <SectionHeader title={t("networkTitle")} subtitle={t("networkSubtitle")} />
      <p className="muted" style={{ maxWidth: 760, marginBottom: 12 }}>
        {t("networkIntro")}
      </p>

      <DataState loading={loading} error={error} onRetry={loadOverview}>
        {overview && (
          <>
            <div className="kpis" style={{ marginBottom: 14 }}>
              <KpiCard
                label={t("networkStatNetworks")}
                value={overview.networkCount}
                tone="brand"
                icon={<IconNetwork className="h-4 w-4" />}
              />
              <KpiCard label={t("networkStatFunnels")} value={overview.funnelCount} tone="red" />
              <KpiCard label={t("networkStatEntities")} value={overview.entityCount} tone="brand" />
              <KpiCard label={t("networkStatLinks")} value={overview.linkCount} tone="brand" />
            </div>
            <p className="muted" style={{ fontSize: 12, marginTop: -4, marginBottom: 14 }}>
              {t("networkStatBreakdown", {
                customers: overview.customerCount,
                counterparties: overview.counterpartyCount,
              })}
            </p>

            <div className="netgrid">
              {/* Networks list */}
              <Card>
                <div className="card-h">
                  <strong>{t("networkNetworksTitle")}</strong>
                </div>
                <div className="card-b" style={{ display: "grid", gap: 8 }}>
                  {overview.networks.length === 0 ? (
                    <EmptyState
                      compact
                      icon={<IconNetwork className="h-7 w-7" />}
                      message={t("networkNetworksEmpty")}
                    />
                  ) : (
                    overview.networks.map((net) => (
                      <NetworkRow
                        key={net.id}
                        net={net}
                        active={view?.kind === "network" && view.id === net.id}
                        onSelect={() => void loadNetwork(net.id)}
                      />
                    ))
                  )}
                </div>
              </Card>

              {/* Graph + summary */}
              <div style={{ display: "grid", gap: 14, alignContent: "start" }}>
                <Card>
                  <div
                    className="card-h"
                    style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
                  >
                    <strong>
                      {view?.kind === "customer" && graph?.center
                        ? t("networkEgoTitle", {
                            name: nodeById.get(graph.center)?.label ?? "",
                          })
                        : t("networkGraphTitleNetwork")}
                    </strong>
                    {view?.kind === "customer" && (
                      <div className="field" style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <span className="lbl" style={{ margin: 0 }}>{t("networkDepthLabel")}</span>
                        <Segmented
                          value={String(depth)}
                          onChange={(v) => changeDepth(Number(v))}
                          ariaLabel={t("networkDepthLabel")}
                          options={[
                            { value: "1", label: "1" },
                            { value: "2", label: "2" },
                            { value: "3", label: "3" },
                          ]}
                        />
                      </div>
                    )}
                  </div>
                  <div className="card-b">
                    <DataState loading={graphLoading} error={graphError} onRetry={() => view && (view.kind === "network" ? loadNetwork(view.id) : loadCustomer(view.id, depth))}>
                      {!graph ? (
                        <EmptyState
                          icon={<IconNetwork className="h-8 w-8" />}
                          message={t("networkGraphEmpty")}
                        />
                      ) : graph.nodes.length <= 1 ? (
                        <EmptyState
                          compact
                          icon={<IconNetwork className="h-7 w-7" />}
                          message={t("networkNoLinks")}
                        />
                      ) : (
                        <>
                          {graph.truncated && (
                            <p className="note" style={{ marginBottom: 10 }}>
                              {t("networkTruncated", { n: graph.nodes.length })}
                            </p>
                          )}
                          <GraphCanvas
                            graph={graph}
                            positions={positions}
                            selectedId={selectedNode?.id ?? null}
                            pathNodeIds={pathNodeIds}
                            pathEdgeKeys={pathEdgeKeys}
                            onNodeClick={onNodeClick}
                          />
                          <GraphLegend t={t} />
                        </>
                      )}
                    </DataState>
                  </div>
                </Card>

                {selectedNode && (
                  <NodeDetail
                    node={selectedNode}
                    onOpenProfile={() => jumpTo(navigate, "customers", selectedNode.id, { label: selectedNode.label })}
                    onClose={() => setSelectedNode(null)}
                  />
                )}

                {summary && (
                  <NetworkSummaryPanel
                    summary={summary}
                    onOpenCustomer={(id, label) => jumpTo(navigate, "customers", id, { label })}
                    onFocusCustomer={(id) => void loadCustomer(id, depth)}
                  />
                )}

                {graph && customerNodes.length >= 2 && (
                  <Card>
                    <div className="card-h">
                      <strong>{t("networkPathTitle")}</strong>
                    </div>
                    <div className="card-b" style={{ display: "grid", gap: 10 }}>
                      <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                        {t("networkPathHint")}
                      </p>
                      <div className="filters" style={{ gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
                        <label className="field">
                          <span className="lbl">{t("networkPathFrom")}</span>
                          <select className="input" value={pathFrom} onChange={(e) => setPathFrom(e.target.value)}>
                            <option value="">{t("networkPathPick")}</option>
                            {customerNodes.map((n) => (
                              <option key={n.id} value={n.id}>{n.label}</option>
                            ))}
                          </select>
                        </label>
                        <label className="field">
                          <span className="lbl">{t("networkPathTo")}</span>
                          <select className="input" value={pathTo} onChange={(e) => setPathTo(e.target.value)}>
                            <option value="">{t("networkPathPick")}</option>
                            {customerNodes.map((n) => (
                              <option key={n.id} value={n.id}>{n.label}</option>
                            ))}
                          </select>
                        </label>
                        <Button variant="ghost" type="button" disabled={!pathFrom || !pathTo} onClick={() => void tracePath()}>
                          {t("networkFindPath")}
                        </Button>
                      </div>
                      {path && (
                        <p className={`note ${path.found ? "" : "danger"}`} role="status">
                          {path.found
                            ? `${t("networkPathFound", { hops: path.hops })} — ${path.nodes.map((n) => n.label).join(" → ")}`
                            : t("networkPathNone")}
                        </p>
                      )}
                    </div>
                  </Card>
                )}
              </div>
            </div>
          </>
        )}
      </DataState>
    </div>
  );
}

function NetworkRow({ net, active, onSelect }: { net: NetworkSummary; active: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  const top = net.sharedCounterparties[0];
  return (
    <button
      type="button"
      className={`netrow${active ? " on" : ""}`}
      onClick={onSelect}
      aria-pressed={active}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between" }}>
        <span className={`pill ${RISK_PILL[net.risk] ?? "gray"}`}>{t(`risk_${net.risk}`, net.risk)}</span>
        <span className="muted" style={{ fontSize: 12 }}>
          {t("networkAccountsN", { n: net.customerCount })}
        </span>
      </div>
      <div style={{ fontSize: 13, fontWeight: 500, marginTop: 4 }}>
        {top ? top.name : t("networkNetworksTitle")}
        {top && top.customerCount >= 3 && <span className="pill red sm" style={{ marginInlineStart: 6 }}>{t("networkFunnel")}</span>}
      </div>
      {net.reasons[0] && (
        <div className="muted" style={{ fontSize: 11.5, marginTop: 3 }}>{net.reasons[0]}</div>
      )}
    </button>
  );
}

function GraphCanvas({
  graph,
  positions,
  selectedId,
  pathNodeIds,
  pathEdgeKeys,
  onNodeClick,
}: {
  graph: NetworkGraph;
  positions: Map<string, { x: number; y: number }>;
  selectedId: string | null;
  pathNodeIds: Set<string>;
  pathEdgeKeys: Set<string>;
  onNodeClick: (n: GraphNode) => void;
}) {
  const { t } = useTranslation();
  const highlighting = pathNodeIds.size > 0;
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      width="100%"
      role="group"
      aria-label={t("networkGraphTitleNetwork")}
      style={{ maxHeight: 520, background: "var(--surface)", borderRadius: "var(--radius)" }}
    >
      {graph.edges.map((e: GraphEdge) => {
        const a = positions.get(e.source);
        const b = positions.get(e.target);
        if (!a || !b) return null;
        const onPath = pathEdgeKeys.has([e.source, e.target].sort().join("|"));
        const stroke = onPath ? "var(--brand)" : e.flagged ? "var(--red)" : "var(--line-2)";
        const width = onPath ? 3 : 1 + Math.min(e.txnCount, 6) * 0.4;
        return (
          <line
            key={`${e.source}|${e.target}`}
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            style={{ stroke, strokeWidth: width, opacity: highlighting && !onPath ? 0.25 : 0.8 }}
          >
            <title>{t("networkPaymentsN", { n: e.txnCount })}</title>
          </line>
        );
      })}
      {graph.nodes.map((n) => {
        const p = positions.get(n.id);
        if (!p) return null;
        const isCustomer = n.kind === "customer";
        const dim = highlighting && !pathNodeIds.has(n.id);
        const selected = n.id === selectedId;
        const r = 17;
        return (
          <g
            key={n.id}
            transform={`translate(${p.x} ${p.y})`}
            role="button"
            tabIndex={0}
            aria-label={n.label}
            data-testid={`net-node-${n.id}`}
            onClick={() => onNodeClick(n)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                onNodeClick(n);
              }
            }}
            style={{ cursor: "pointer", opacity: dim ? 0.3 : 1 }}
          >
            {isCustomer ? (
              <circle
                r={r}
                style={{
                  fill: nodeFill(n),
                  stroke: selected ? "var(--brand)" : "var(--bg)",
                  strokeWidth: selected ? 3 : 2,
                }}
              />
            ) : (
              <rect
                x={-r}
                y={-r}
                width={r * 2}
                height={r * 2}
                rx={4}
                style={{
                  fill: "var(--bg)",
                  stroke: selected ? "var(--brand)" : nodeFill(n),
                  strokeWidth: selected ? 3 : 2,
                }}
              />
            )}
            {n.sanctioned && (
              <circle cx={r - 3} cy={-(r - 3)} r={4.5} style={{ fill: "var(--red)", stroke: "var(--bg)", strokeWidth: 1 }} />
            )}
            <text
              y={r + 14}
              textAnchor="middle"
              style={{ fill: "var(--ink-2)", fontSize: 11, fontWeight: isCustomer ? 600 : 400 }}
            >
              {truncate(n.label, 18)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function GraphLegend({ t }: { t: (k: string) => string }) {
  const items: { swatch: React.CSSProperties; label: string }[] = [
    { swatch: { background: "var(--green)", borderRadius: "50%" }, label: t("networkLegendCustomer") },
    { swatch: { background: "var(--bg)", border: "2px solid var(--ink-3)", borderRadius: 3 }, label: t("networkLegendCounterparty") },
    { swatch: { background: "var(--bg)", border: "2px solid var(--red)", borderRadius: 3 }, label: t("networkLegendSanctioned") },
    { swatch: { background: "var(--red)", height: 3, borderRadius: 2, alignSelf: "center" }, label: t("networkLegendFlagged") },
  ];
  return (
    <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 10, fontSize: 11.5 }} className="muted">
      {items.map((it) => (
        <span key={it.label} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span aria-hidden="true" style={{ width: 14, height: 14, display: "inline-block", ...it.swatch }} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

function NodeDetail({ node, onOpenProfile, onClose }: { node: GraphNode; onOpenProfile: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const isCustomer = node.kind === "customer";
  return (
    <Card>
      <div className="card-h" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>{node.label}</strong>
        <button type="button" className="lnk" onClick={onClose} aria-label={t("networkClear")}>×</button>
      </div>
      <div className="card-b" style={{ display: "grid", gap: 6, fontSize: 13 }}>
        <div className="muted">{isCustomer ? t("networkNodeCustomer") : t("networkNodeCounterparty")}</div>
        {isCustomer && node.ref && <div className="miniid">{node.ref}</div>}
        {isCustomer && node.risk && (
          <div>
            <span className={`pill ${RISK_PILL[node.risk] ?? "gray"}`}>{t(`risk_${node.risk}`, node.risk)}</span>
            {node.flags.map((f) => (
              <span key={f} className="pill amber sm" style={{ marginInlineStart: 6 }}>{t(`alTypology_${f}`, f)}</span>
            ))}
          </div>
        )}
        {!isCustomer && node.country && <div className="sub">{t("networkNodeCountry")}: {node.country.toUpperCase()}</div>}
        {!isCustomer && node.sanctioned && <div className="pill red sm">{t("networkNodeSanctioned")}</div>}
        <div className="muted" style={{ fontSize: 12 }}>{t("networkNodeDegree", { n: node.degree })}</div>
        {isCustomer && (
          <div style={{ marginTop: 4 }}>
            <Button variant="ghost" type="button" onClick={onOpenProfile}>{t("networkOpenProfile")}</Button>
          </div>
        )}
      </div>
    </Card>
  );
}

function NetworkSummaryPanel({
  summary,
  onOpenCustomer,
  onFocusCustomer,
}: {
  summary: NetworkSummary;
  onOpenCustomer: (id: string, label: string) => void;
  onFocusCustomer: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <Card>
      <div className="card-h" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className={`pill ${RISK_PILL[summary.risk] ?? "gray"}`}>{t(`risk_${summary.risk}`, summary.risk)}</span>
        <strong>{t("networkSummaryTitle")}</strong>
      </div>
      <div className="card-b" style={{ display: "grid", gap: 12 }}>
        {summary.reasons.length ? (
          <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13, display: "grid", gap: 4 }}>
            {summary.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        ) : (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>{t("networkReasonsNone")}</p>
        )}

        <div>
          <div className="lbl">{t("networkCustomersTitle")}</div>
          <div style={{ display: "grid", gap: 4, marginTop: 6 }}>
            {summary.customers.map((c) => (
              <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between" }}>
                <button type="button" className="lnk" style={{ fontWeight: 500 }} onClick={() => onOpenCustomer(c.id, c.name)}>
                  {c.name}
                </button>
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <span className={`pill ${RISK_PILL[c.risk] ?? "gray"} sm`}>{t(`risk_${c.risk}`, c.risk)}</span>
                  <button type="button" className="lnk sub" onClick={() => onFocusCustomer(c.id)}>{t("networkFocus")}</button>
                </span>
              </div>
            ))}
          </div>
        </div>

        {summary.sharedCounterparties.length > 0 && (
          <div>
            <div className="lbl">{t("networkSharedTitle")}</div>
            <div style={{ display: "grid", gap: 4, marginTop: 6 }}>
              {summary.sharedCounterparties.map((s) => (
                <div key={s.id} style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between", fontSize: 13 }}>
                  <span>
                    {s.name}
                    {s.sanctioned && <span className="pill red sm" style={{ marginInlineStart: 6 }}>{t("networkNodeSanctioned")}</span>}
                  </span>
                  <span className="muted" style={{ fontSize: 12 }}>{t("networkAccountsN", { n: s.customerCount })}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
