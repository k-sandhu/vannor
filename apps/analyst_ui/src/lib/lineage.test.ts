import { describe, expect, it } from "vitest";
import { lineageOf } from "./lineage";
import type { AlertRecord, CaseRecord, CustomerRecord, TransactionRecord } from "../types";

// Minimal record factories — only the fields the resolver walks matter; the
// rest are filled to satisfy the types (the resolver never reads them).
const caseRec = (over: Partial<CaseRecord> = {}): CaseRecord =>
  ({
    id: "c1",
    ref: "CASE-0001",
    createdTs: 0,
    updatedTs: 0,
    subjectName: "ACME Corp",
    subjectQuery: { name: "ACME Corp" },
    screeningRunId: "run-1",
    entityId: "e1",
    entityCaption: "ACME",
    entitySchema: "Company",
    score: 0.9,
    risk: "high",
    datasets: [],
    topics: [],
    status: "open",
    assignee: "",
    openedBy: "analyst1",
    notes: [],
    ...over,
  }) as CaseRecord;

const alertRec = (over: Partial<AlertRecord> = {}): AlertRecord =>
  ({
    id: "a7",
    ref: "ALERT-7",
    createdTs: 0,
    updatedTs: 0,
    source: "screening",
    typology: "sanctions",
    severity: "high",
    score: 0.9,
    customerId: "cust-1",
    subjectName: "ACME Corp",
    entityId: "e1",
    detail: {},
    status: "escalated",
    caseId: "c1",
    assignee: "",
    resolvedBy: null,
    resolvedTs: null,
    resolution: null,
    ...over,
  }) as AlertRecord;

const customerRec = (over: Partial<CustomerRecord> = {}): CustomerRecord =>
  ({
    id: "cust-1",
    ref: "CUST-000001",
    createdTs: 0,
    updatedTs: 0,
    name: "ACME Corporation",
    schema: "Company",
    nationality: null,
    branch: "HQ",
    birthDate: null,
    idNumber: null,
    passportNumber: null,
    registrationNumber: null,
    address: null,
    risk: "high",
    riskScore: 0.9,
    status: "active",
    screeningRunId: null,
    screenedTs: null,
    createdBy: "analyst1",
    openAlerts: 1,
    events: [],
    ...over,
  }) as CustomerRecord;

const txnRec = (over: Partial<TransactionRecord> = {}): TransactionRecord =>
  ({
    id: "t1",
    ref: "TX-9001",
    customerId: "cust-1",
    ts: 1,
    amount: 100,
    currency: "USD",
    direction: "credit",
    channel: "wire",
    counterpartyName: null,
    counterpartyCountry: null,
    description: null,
    ingestBatchId: null,
    ingestedTs: 1,
    alertIds: [],
    ...over,
  }) as TransactionRecord;

describe("lineageOf (#215, relationship-lineage)", () => {
  it("builds customer › alert › case from a case's source alert and customer", () => {
    const out = lineageOf(
      { route: "cases", id: "c1" },
      { cases: [caseRec()], alerts: [alertRec()], customers: [customerRec()] },
    );
    expect(out).toEqual([
      { route: "customers", recordId: "cust-1", label: "ACME Corporation" },
      { route: "alerts", recordId: "a7", label: "ALERT-7" },
      { route: "cases", recordId: "c1", label: "CASE-0001" },
    ]);
  });

  it("falls back to the alert's subject name when the full customer record isn't loaded", () => {
    const out = lineageOf({ route: "cases", id: "c1" }, { cases: [caseRec()], alerts: [alertRec()] });
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ route: "customers", recordId: "cust-1", label: "ACME Corp" });
  });

  it("drops the customer crumb when the source alert has no customerId (alert › case)", () => {
    const out = lineageOf(
      { route: "cases", id: "c1" },
      { cases: [caseRec()], alerts: [alertRec({ customerId: null })] },
    );
    expect(out.map((c) => c.route)).toEqual(["alerts", "cases"]);
  });

  it("returns no lineage for a case with no source alert (trivial chain)", () => {
    expect(lineageOf({ route: "cases", id: "c1" }, { cases: [caseRec()], alerts: [] })).toEqual([]);
  });

  it("returns no lineage when the case isn't in the passed store", () => {
    expect(lineageOf({ route: "cases", id: "missing" }, { cases: [caseRec()] })).toEqual([]);
  });

  it("builds customer › alert for an alert with a customer link", () => {
    const out = lineageOf({ route: "alerts", id: "a7" }, { alerts: [alertRec()] });
    expect(out).toEqual([
      { route: "customers", recordId: "cust-1", label: "ACME Corp" },
      { route: "alerts", recordId: "a7", label: "ALERT-7" },
    ]);
  });

  it("upgrades the alert's customer label to the canonical name when available", () => {
    const out = lineageOf({ route: "alerts", id: "a7" }, { alerts: [alertRec()], customers: [customerRec()] });
    expect(out[0].label).toBe("ACME Corporation");
  });

  it("returns no lineage for an alert without a customer link", () => {
    expect(lineageOf({ route: "alerts", id: "a7" }, { alerts: [alertRec({ customerId: null })] })).toEqual([]);
  });

  it("builds customer › transaction for a transaction with a customer link", () => {
    const out = lineageOf(
      { route: "transactions", id: "t1" },
      { transactions: [txnRec()], customers: [customerRec()] },
    );
    expect(out).toEqual([
      { route: "customers", recordId: "cust-1", label: "ACME Corporation" },
      { route: "transactions", recordId: "t1", label: "TX-9001" },
    ]);
  });

  it("falls back to a short customer id when the customer record isn't loaded", () => {
    const out = lineageOf({ route: "transactions", id: "t1" }, { transactions: [txnRec({ customerId: "cust-1" })] });
    expect(out[0]).toEqual({ route: "customers", recordId: "cust-1", label: "cust-1" });
  });

  it("returns no lineage for a transaction without a customer link", () => {
    expect(
      lineageOf({ route: "transactions", id: "t1" }, { transactions: [txnRec({ customerId: null })] }),
    ).toEqual([]);
  });

  it("returns no lineage for a customer — a customer is the root of the chain", () => {
    expect(lineageOf({ route: "customers", id: "cust-1" }, { customers: [customerRec()] })).toEqual([]);
  });
});
