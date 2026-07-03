import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { DEFAULT_SETTINGS, SETTINGS_KEY, type Settings } from "../types";
import { persistLang, readPersistedLang } from "./lang";

function storedSettings(): Partial<Settings> {
  const raw = localStorage.getItem(SETTINGS_KEY);
  return raw ? (JSON.parse(raw) as Partial<Settings>) : {};
}

describe("language persistence (issue #361)", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage("en");
    localStorage.clear(); // the change above persists "en"; keep isolation
  });

  it("reads null when nothing is persisted (defaults to English)", () => {
    expect(readPersistedLang()).toBeNull();
  });

  it("round-trips: persistLang writes what readPersistedLang reads", () => {
    persistLang("ar");
    expect(readPersistedLang()).toBe("ar");
    persistLang("en");
    expect(readPersistedLang()).toBe("en");
  });

  it("preserves the other persisted settings on write", () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, theme: "dark", defaultLimit: 25 }),
    );
    persistLang("ar");
    const s = storedSettings();
    expect(s.lang).toBe("ar");
    expect(s.theme).toBe("dark"); // untouched
    expect(s.defaultLimit).toBe(25); // untouched
  });

  it("heals a corrupt settings blob instead of throwing", () => {
    localStorage.setItem(SETTINGS_KEY, "{not json");
    expect(readPersistedLang()).toBeNull();
    persistLang("ar");
    const s = storedSettings();
    expect(s.lang).toBe("ar");
    expect(s.theme).toBe(DEFAULT_SETTINGS.theme); // re-seeded from defaults
  });

  it("normalizes an unknown language code to English", () => {
    persistLang("fr");
    expect(readPersistedLang()).toBe("en");
  });

  it("persists automatically on i18n.changeLanguage (the languageChanged hook)", async () => {
    await i18n.changeLanguage("ar");
    expect(storedSettings().lang).toBe("ar");
    await i18n.changeLanguage("en");
    expect(storedSettings().lang).toBe("en");
  });
});
