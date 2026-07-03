import { DEFAULT_SETTINGS, SETTINGS_KEY, type Settings, type ThemePref } from "../types";

/** The OS-level colour-scheme signal (absent under older jsdom). */
function systemQuery(): MediaQueryList | null {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
}

/** Collapse a preference to the concrete scheme to render. */
export function resolveTheme(pref: ThemePref): "light" | "dark" {
  if (pref === "system") return systemQuery()?.matches ? "dark" : "light";
  return pref;
}

/** Order the topbar quick-toggle cycles through. Includes "system" so that
 *  option is reachable from the toggle and never silently stranded (BF-27);
 *  Settings' picker stays the authoritative source for the same preference. */
const THEME_CYCLE: readonly ThemePref[] = ["light", "dark", "system"];

/** The next preference for the topbar toggle: light -> dark -> system -> light. */
export function nextTheme(pref: ThemePref): ThemePref {
  const i = THEME_CYCLE.indexOf(pref);
  return THEME_CYCLE[(i + 1) % THEME_CYCLE.length];
}

/** Apply a preference to <html data-theme> (the CSS token switch). For
 *  "system" it also tracks OS changes; returns an unsubscribe so callers
 *  (the store effect) can detach the listener when the preference changes. */
export function applyTheme(pref: ThemePref): () => void {
  const set = () => document.documentElement.setAttribute("data-theme", resolveTheme(pref));
  set();
  const mq = pref === "system" ? systemQuery() : null;
  if (mq) {
    mq.addEventListener("change", set);
    return () => mq.removeEventListener("change", set);
  }
  return () => {};
}

/** Apply the persisted preference before React mounts, so the first paint
 *  (and the pre-auth error screen) already use the right scheme. */
export function initTheme(): void {
  let pref: ThemePref = DEFAULT_SETTINGS.theme;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const stored = (JSON.parse(raw) as Partial<Settings>).theme;
      if (stored === "light" || stored === "dark" || stored === "system") pref = stored;
    }
  } catch {
    /* unreadable settings — fall back to the default */
  }
  applyTheme(pref);
}
