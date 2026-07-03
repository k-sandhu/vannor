import { CASE_STATUSES, type CaseRecord, type CaseStatus } from "../types";

export const ACTIVE_CASE_FILTER = "active";

export type CaseStatusFilter = "all" | typeof ACTIVE_CASE_FILTER | CaseStatus;

export const ACTIVE_CASE_STATUSES = ["open", "in_review", "escalated"] as const satisfies readonly CaseStatus[];

const ACTIVE_CASE_STATUS_SET = new Set<CaseStatus>(ACTIVE_CASE_STATUSES);

export function isActiveCaseStatus(status: string): status is (typeof ACTIVE_CASE_STATUSES)[number] {
  return ACTIVE_CASE_STATUS_SET.has(status as CaseStatus);
}

export function activeCaseCount(cases: Pick<CaseRecord, "status">[]): number {
  return cases.filter((c) => isActiveCaseStatus(c.status)).length;
}

export function activeCaseCountFromStatusCounts(
  counts: Record<string, number> | null | undefined,
  fallback = 0,
): number {
  if (!counts) return fallback;
  let foundActiveKey = false;
  let total = 0;
  for (const status of ACTIVE_CASE_STATUSES) {
    if (Object.prototype.hasOwnProperty.call(counts, status)) foundActiveKey = true;
    total += counts[status] ?? 0;
  }
  return foundActiveKey ? total : fallback;
}

export function caseStatusFilterFromParam(raw: string): CaseStatusFilter {
  if (raw === ACTIVE_CASE_FILTER) return ACTIVE_CASE_FILTER;
  if (CASE_STATUSES.includes(raw as CaseStatus)) return raw as CaseStatus;
  return "all";
}

export function matchesCaseStatusFilter(c: Pick<CaseRecord, "status">, filter: CaseStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === ACTIVE_CASE_FILTER) return isActiveCaseStatus(c.status);
  return c.status === filter;
}
