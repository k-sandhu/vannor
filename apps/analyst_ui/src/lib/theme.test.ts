import { afterEach, describe, expect, it } from "vitest";
import { applyTheme, initTheme, nextTheme, resolveTheme } from "./theme";
import { SETTINGS_KEY } from "../types";

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

describe("resolveTheme", () => {
  it("passes explicit preferences through", () => {
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
  });

  it("collapses 'system' to a concrete scheme", () => {
    expect(["light", "dark"]).toContain(resolveTheme("system"));
  });
});

describe("nextTheme", () => {
  it("cycles light -> dark -> system -> light (matches the Settings picker order)", () => {
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
    expect(nextTheme("system")).toBe("light");
  });

  it("reaches 'system' from the quick-toggle so it is never silently stranded", () => {
    // Two clicks from the default 'light' must surface the system option.
    expect(nextTheme(nextTheme("light"))).toBe("system");
  });
});

describe("applyTheme", () => {
  it("sets data-theme on <html> (the CSS token switch)", () => {
    applyTheme("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    applyTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("returns an unsubscribe that can be called safely", () => {
    const off = applyTheme("system");
    expect(() => off()).not.toThrow();
  });
});

describe("initTheme", () => {
  it("applies the persisted preference before React mounts", () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: "dark" }));
    initTheme();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("falls back to the system scheme when nothing is persisted", () => {
    initTheme();
    expect(document.documentElement.getAttribute("data-theme")).toBe(resolveTheme("system"));
  });

  it("survives corrupt persisted settings", () => {
    localStorage.setItem(SETTINGS_KEY, "{not json");
    expect(() => initTheme()).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe(resolveTheme("system"));
  });
});
