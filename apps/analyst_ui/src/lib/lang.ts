import { DEFAULT_SETTINGS, SETTINGS_KEY, type Settings } from "../types";

/** UI languages the console ships. */
export type Lang = "en" | "ar";

/** The persisted UI language, or null when unset/corrupt (callers default to
 *  English). Read pre-React by i18n.ts — same boot pattern as lib/theme.ts —
 *  so an Arabic analyst isn't flashed back to English+LTR on every reload
 *  (issue #361). */
export function readPersistedLang(): Lang | null {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Settings>;
    return parsed.lang === "ar" || parsed.lang === "en" ? parsed.lang : null;
  } catch {
    return null;
  }
}

/** Persist the language into the shared Settings object. Read-modify-write so
 *  the other preferences (theme, thresholds) survive; a corrupt blob is healed
 *  by re-seeding from defaults; storage failures are non-fatal (the language
 *  simply won't stick). Wired to i18next's `languageChanged` event so every
 *  changeLanguage caller persists automatically. */
export function persistLang(lng: string): void {
  const lang: Lang = lng === "ar" ? "ar" : "en";
  let base: Settings = { ...DEFAULT_SETTINGS };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) base = { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    // corrupt JSON — fall through and overwrite with a healed object
  }
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...base, lang }));
  } catch {
    // storage unavailable (private mode/quota) — non-fatal
  }
}
