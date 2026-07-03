import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  addCaseNoteApi,
  assignCase as assignCaseApi,
  createCase,
  getAnalytics,
  listCases,
  listHistory,
  setCaseStatusApi,
  type AnalyticsSummary,
  type ScreenHit,
  type ScreenRequest,
} from "./api";
import { applyTheme } from "./lib/theme";
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  type CaseRecord,
  type CaseStatus,
  type HistoryEntry,
  type Settings,
} from "./types";

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export interface OpenCaseInput {
  hit: ScreenHit;
  query: ScreenRequest;
  screeningRunId?: string | null;
}

export interface StoreValue {
  loading: boolean;
  error: string | null;
  /** Epoch ms of the last successful load — drives the "Updated Nm ago"
   *  freshness stamp on store-backed pages. Null until the first load lands. */
  lastLoaded: number | null;
  settings: Settings;
  history: HistoryEntry[];
  cases: CaseRecord[];
  analytics: AnalyticsSummary | null;
  refresh: () => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => void;
  resetSettings: () => void;
  openCase: (input: OpenCaseInput) => Promise<CaseRecord>;
  caseForEntity: (entityId: string) => CaseRecord | undefined;
  setCaseStatus: (id: string, status: CaseStatus) => Promise<CaseRecord>;
  addCaseNote: (id: string, text: string) => Promise<void>;
  /** Assign or claim a case (#297). The gateway enforces the role logic. */
  assignCase: (id: string, assignee: string, note?: string) => Promise<CaseRecord>;
}

const StoreContext = createContext<StoreValue | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastLoaded, setLastLoaded] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const [h, c, a] = await Promise.all([listHistory(), listCases(), getAnalytics()]);
      setHistory(h);
      setCases(c);
      setAnalytics(a);
      setLastLoaded(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load data");
    } finally {
      setLoading(false);
    }
  }, []);

  // Refresh just the analytics after a case mutation (counts changed).
  const refreshAnalytics = useCallback(async () => {
    try {
      setAnalytics(await getAnalytics());
    } catch {
      /* keep stale analytics on a transient failure */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Keep <html data-theme> in sync with the preference (and the OS when "system").
  useEffect(() => applyTheme(settings.theme), [settings.theme]);

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((s) => {
      const next = { ...s, ...patch };
      // Merge over the PERSISTED blob, not only this store's mounted state:
      // lib/lang.ts writes `lang` to the same key outside this store (issue
      // #361), and serializing stale in-memory state would silently drop it.
      let persisted: Partial<Settings> = {};
      try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (raw) persisted = JSON.parse(raw) as Partial<Settings>;
      } catch {
        /* corrupt blob — overwrite with the healed object below */
      }
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...persisted, ...next }));
      } catch {
        /* ignore quota / private-mode errors */
      }
      return next;
    });
  }, []);

  const resetSettings = useCallback(() => {
    try {
      localStorage.removeItem(SETTINGS_KEY);
    } catch {
      /* ignore */
    }
    setSettings({ ...DEFAULT_SETTINGS });
  }, []);

  const openCase = useCallback<StoreValue["openCase"]>(
    async ({ hit, query, screeningRunId }) => {
      const created = await createCase({
        entityId: hit.id,
        entityCaption: hit.caption ?? hit.id,
        entitySchema: hit.schema,
        score: hit.score,
        datasets: hit.datasets,
        topics: hit.topics,
        subjectQuery: query,
        screeningRunId,
      });
      setCases((cs) =>
        cs.some((c) => c.id === created.id)
          ? cs.map((c) => (c.id === created.id ? created : c))
          : [created, ...cs],
      );
      void refreshAnalytics();
      return created;
    },
    [refreshAnalytics],
  );

  const caseForEntity = useCallback(
    (entityId: string) => cases.find((c) => c.entityId === entityId),
    [cases],
  );

  const setCaseStatus = useCallback<StoreValue["setCaseStatus"]>(
    async (id, status) => {
      const updated = await setCaseStatusApi(id, status);
      setCases((cs) => cs.map((c) => (c.id === id ? updated : c)));
      void refreshAnalytics();
      return updated;
    },
    [refreshAnalytics],
  );

  const addCaseNote = useCallback<StoreValue["addCaseNote"]>(async (id, text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const updated = await addCaseNoteApi(id, trimmed);
    setCases((cs) => cs.map((c) => (c.id === id ? updated : c)));
  }, []);

  const assignCase = useCallback<StoreValue["assignCase"]>(
    async (id, assignee, note) => {
      const updated = await assignCaseApi(id, assignee, note);
      setCases((cs) => cs.map((c) => (c.id === id ? updated : c)));
      void refreshAnalytics();
      return updated;
    },
    [refreshAnalytics],
  );

  const value = useMemo<StoreValue>(
    () => ({
      loading,
      error,
      lastLoaded,
      settings,
      history,
      cases,
      analytics,
      refresh,
      updateSettings,
      resetSettings,
      openCase,
      caseForEntity,
      setCaseStatus,
      addCaseNote,
      assignCase,
    }),
    [
      loading,
      error,
      lastLoaded,
      settings,
      history,
      cases,
      analytics,
      refresh,
      updateSettings,
      resetSettings,
      openCase,
      caseForEntity,
      setCaseStatus,
      addCaseNote,
      assignCase,
    ],
  );

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used within <StoreProvider>");
  return ctx;
}
