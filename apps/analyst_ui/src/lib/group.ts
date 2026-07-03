export type SeverityBand = "critical" | "high" | "medium" | "low";
export type RiskBand = "high" | "medium" | "low" | "unscored";

export const SEVERITY_RANK: Record<SeverityBand, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export const RISK_RANK: Record<RiskBand, number> = {
  high: 3,
  medium: 2,
  low: 1,
  unscored: 0,
};

const DEFAULT_OVERDUE_MS = 72 * 3_600_000;

export interface GroupAggregate {
  count: number;
  totalAmount?: number;
  currency?: string;
  currencies: string[];
  worstSeverity: SeverityBand | null;
  worstRisk: RiskBand | null;
  openCount?: number;
  flaggedCount?: number;
  overdueCount: number;
  newestTimestamp: number | null;
  oldestActiveTimestamp: number | null;
  critical: boolean;
}

export interface RowGroup<T> {
  key: string;
  label: string;
  rows: T[];
  aggregate: GroupAggregate;
}

export interface GroupRowsOptions<T> {
  labelFn?: (key: string, rows: T[]) => string;
  amountFn?: (row: T) => number | null | undefined;
  currencyFn?: (row: T) => string | null | undefined;
  severityFn?: (row: T) => SeverityBand | null | undefined;
  riskFn?: (row: T) => RiskBand | null | undefined;
  openFn?: (row: T) => boolean;
  openCountFn?: (row: T) => number | null | undefined;
  flaggedFn?: (row: T) => boolean;
  flaggedCountFn?: (row: T) => number | null | undefined;
  timestampFn?: (row: T) => number | null | undefined;
  activeTimestampFn?: (row: T) => number | null | undefined;
  now?: number;
  overdueMs?: number;
  unknownKey?: string;
}

interface MutableGroup<T> {
  key: string;
  rows: T[];
  aggregate: GroupAggregate;
  currencySet: Set<string>;
}

export function groupRows<T>(
  rows: T[],
  keyFn: (row: T) => string | number | null | undefined,
  options: GroupRowsOptions<T> = {},
): RowGroup<T>[] {
  const groups = new Map<string, MutableGroup<T>>();
  const now = options.now ?? Date.now();
  const overdueMs = options.overdueMs ?? DEFAULT_OVERDUE_MS;

  for (const row of rows) {
    const rawKey = keyFn(row);
    const key = rawKey == null || rawKey === "" ? options.unknownKey ?? "unknown" : String(rawKey);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        rows: [],
        currencySet: new Set<string>(),
        aggregate: {
          count: 0,
          currencies: [],
          worstSeverity: null,
          worstRisk: null,
          overdueCount: 0,
          newestTimestamp: null,
          oldestActiveTimestamp: null,
          critical: false,
        },
      };
      groups.set(key, group);
    }

    group.rows.push(row);
    const agg = group.aggregate;
    agg.count += 1;

    const amount = options.amountFn?.(row);
    if (typeof amount === "number" && Number.isFinite(amount)) {
      agg.totalAmount = (agg.totalAmount ?? 0) + amount;
    }

    const currency = options.currencyFn?.(row);
    if (currency) group.currencySet.add(currency);

    const severity = options.severityFn?.(row) ?? null;
    if (severity && (!agg.worstSeverity || SEVERITY_RANK[severity] > SEVERITY_RANK[agg.worstSeverity])) {
      agg.worstSeverity = severity;
    }

    const risk = options.riskFn?.(row) ?? null;
    if (risk && (!agg.worstRisk || RISK_RANK[risk] > RISK_RANK[agg.worstRisk])) {
      agg.worstRisk = risk;
    }

    if (options.openFn) {
      agg.openCount = (agg.openCount ?? 0) + (options.openFn(row) ? 1 : 0);
    }
    const openCount = options.openCountFn?.(row);
    if (typeof openCount === "number" && Number.isFinite(openCount)) {
      agg.openCount = (agg.openCount ?? 0) + openCount;
    }

    if (options.flaggedFn) {
      agg.flaggedCount = (agg.flaggedCount ?? 0) + (options.flaggedFn(row) ? 1 : 0);
    }
    const flaggedCount = options.flaggedCountFn?.(row);
    if (typeof flaggedCount === "number" && Number.isFinite(flaggedCount)) {
      agg.flaggedCount = (agg.flaggedCount ?? 0) + flaggedCount;
    }

    const ts = options.timestampFn?.(row);
    if (typeof ts === "number" && Number.isFinite(ts)) {
      agg.newestTimestamp = agg.newestTimestamp == null ? ts : Math.max(agg.newestTimestamp, ts);
    }

    const activeTs = options.activeTimestampFn?.(row);
    if (typeof activeTs === "number" && Number.isFinite(activeTs)) {
      agg.oldestActiveTimestamp =
        agg.oldestActiveTimestamp == null ? activeTs : Math.min(agg.oldestActiveTimestamp, activeTs);
      if (now - activeTs >= overdueMs) agg.overdueCount += 1;
    }
  }

  return Array.from(groups.values())
    .map<RowGroup<T>>((group) => {
      const currencies = Array.from(group.currencySet).sort();
      const aggregate: GroupAggregate = {
        ...group.aggregate,
        currencies,
        currency: currencies.length === 1 ? currencies[0] : undefined,
      };
      aggregate.critical = aggregate.worstSeverity === "critical" || aggregate.overdueCount > 0;
      return {
        key: group.key,
        label: options.labelFn?.(group.key, group.rows) ?? group.key,
        rows: group.rows,
        aggregate,
      };
    })
    .sort(compareGroupsWorstFirst);
}

function compareGroupsWorstFirst<T>(a: RowGroup<T>, b: RowGroup<T>): number {
  const ar = groupRank(a.aggregate);
  const br = groupRank(b.aggregate);
  if (ar !== br) return br - ar;
  if (a.aggregate.overdueCount !== b.aggregate.overdueCount) {
    return b.aggregate.overdueCount - a.aggregate.overdueCount;
  }
  const aOpen = a.aggregate.openCount ?? 0;
  const bOpen = b.aggregate.openCount ?? 0;
  if (aOpen !== bOpen) return bOpen - aOpen;
  const aFlagged = a.aggregate.flaggedCount ?? 0;
  const bFlagged = b.aggregate.flaggedCount ?? 0;
  if (aFlagged !== bFlagged) return bFlagged - aFlagged;
  const aAmount = a.aggregate.totalAmount ?? 0;
  const bAmount = b.aggregate.totalAmount ?? 0;
  if (aAmount !== bAmount) return bAmount - aAmount;
  const aNewest = a.aggregate.newestTimestamp ?? 0;
  const bNewest = b.aggregate.newestTimestamp ?? 0;
  if (aNewest !== bNewest) return bNewest - aNewest;
  return a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true });
}

function groupRank(aggregate: GroupAggregate): number {
  return Math.max(
    aggregate.worstSeverity ? SEVERITY_RANK[aggregate.worstSeverity] : 0,
    aggregate.worstRisk ? RISK_RANK[aggregate.worstRisk] : 0,
  );
}
