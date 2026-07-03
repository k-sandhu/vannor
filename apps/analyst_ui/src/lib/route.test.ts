import { beforeEach, describe, expect, it } from "vitest";
import { buildRouteHash, hashParam, hashParams, setHashParam, setHashParams } from "./route";

describe("buildRouteHash", () => {
  it("drops empty/null params and encodes the rest as a query", () => {
    expect(buildRouteHash("cases")).toBe("#/cases");
    expect(buildRouteHash("cases", { status: "open", risk: "", days: null, flag: false })).toBe(
      "#/cases?status=open&flag=false",
    );
  });
});

describe("hashParams / hashParam", () => {
  it("reads the query of the current hash", () => {
    window.location.hash = "#/alerts?status=open&severity=high";
    expect(hashParam("status")).toBe("open");
    expect(hashParam("severity")).toBe("high");
    expect(hashParam("missing")).toBe("");
    expect(hashParams().get("severity")).toBe("high");
  });
});

describe("setHashParam", () => {
  beforeEach(() => {
    window.location.hash = "";
  });

  it("writes a single param onto the current route without clobbering the path", () => {
    window.location.hash = "#/transactions";
    setHashParam("channel", "wire");
    expect(window.location.hash).toBe("#/transactions?channel=wire");
  });

  it("preserves params other agents own (e.g. group) when updating one", () => {
    window.location.hash = "#/alerts?group=severity";
    setHashParam("status", "dismissed");
    const params = hashParams();
    expect(params.get("group")).toBe("severity");
    expect(params.get("status")).toBe("dismissed");
  });

  it("removes a param when set to an empty/null value", () => {
    window.location.hash = "#/customers?risk=high&status=active";
    setHashParam("risk", "");
    expect(hashParam("risk")).toBe("");
    expect(hashParam("status")).toBe("active");
  });

  it("is idempotent — re-setting the same value does not change the hash", () => {
    window.location.hash = "#/alerts?status=open";
    setHashParam("status", "open");
    expect(window.location.hash).toBe("#/alerts?status=open");
  });

  it("falls back to the dashboard route when the hash is empty", () => {
    window.location.hash = "";
    setHashParam("status", "open");
    expect(window.location.hash).toBe("#/dashboard?status=open");
  });
});

describe("setHashParams", () => {
  beforeEach(() => {
    window.location.hash = "";
  });

  it("applies several updates in one write, adding and deleting together", () => {
    window.location.hash = "#/alerts?severity=high&group=severity";
    setHashParams({ status: "dismissed", severity: "", typology: "structuring" });
    const params = hashParams();
    expect(params.get("status")).toBe("dismissed");
    expect(params.get("severity")).toBeNull();
    expect(params.get("typology")).toBe("structuring");
    expect(params.get("group")).toBe("severity"); // untouched
  });

  it("does not touch the hash when nothing changes", () => {
    window.location.hash = "#/alerts?status=open";
    setHashParams({ status: "open" });
    expect(window.location.hash).toBe("#/alerts?status=open");
  });
});
