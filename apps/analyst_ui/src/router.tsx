import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { buildRouteHash, type RouteParams } from "./lib/route";

/** The app's flat set of routes (hash-based, no server config needed). */
export const ROUTES = [
  "dashboard",
  "customers",
  "screening",
  "batch",
  "watchlist",
  "alerts",
  "cases",
  "ctr",
  "transactions",
  "query",
  "network",
  "analytics",
  "bi",
  "history",
  "assistant-workspace",
  "users",
  "integration",
  "assistant",
  "sanctions",
  "system",
  "settings",
  "docs",
  "features",
] as const;

export type Route = (typeof ROUTES)[number];

const DEFAULT_ROUTE: Route = "dashboard";

function parseHash(): Route {
  const raw = window.location.hash.replace(/^#\/?/, "").split("?")[0];
  return (ROUTES as readonly string[]).includes(raw) ? (raw as Route) : DEFAULT_ROUTE;
}

interface RouterValue {
  route: Route;
  navigate: (to: Route, params?: RouteParams) => void;
}

const RouterContext = createContext<RouterValue | null>(null);

export function RouterProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<Route>(() => parseHash());

  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener("hashchange", onChange);
    // Normalise an empty hash to the default route on first load.
    if (!window.location.hash) window.location.hash = `#/${DEFAULT_ROUTE}`;
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  const value = useMemo<RouterValue>(
    () => ({
      route,
      navigate: (to, params) => {
        // Update state directly *and* sync the hash. Not relying solely on the
        // hashchange event keeps navigation deterministic (incl. under jsdom);
        // the listener above still handles back/forward and manual hash edits.
        setRoute(to);
        const nextHash = buildRouteHash(to, params);
        if (window.location.hash !== nextHash) window.location.hash = nextHash;
      },
    }),
    [route],
  );

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterValue {
  const ctx = useContext(RouterContext);
  if (!ctx) throw new Error("useRouter must be used within <RouterProvider>");
  return ctx;
}

/** Non-throwing variant — returns null outside a provider. Lets shared chrome
 *  (e.g. SectionHeader's Breadcrumbs) render safely in isolated component tests
 *  where no RouterProvider is mounted. */
export function useRouterOptional(): RouterValue | null {
  return useContext(RouterContext);
}
