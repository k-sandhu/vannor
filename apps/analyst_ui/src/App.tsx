// SPDX-License-Identifier: Apache-2.0
import { lazy, Suspense } from "react";
import { AppShell } from "./components/AppShell";
import { ToastProvider } from "./components/Toast";
import { RouterProvider, useRouter } from "./router";
import { StoreProvider } from "./store";
import { Alerts } from "./pages/Alerts";
import { Analytics } from "./pages/Analytics";
import { AssistantAdmin } from "./pages/AssistantAdmin";
import { AssistantWorkspace } from "./pages/AssistantWorkspace";
import { Batch } from "./pages/Batch";
import { BI } from "./pages/BI";
import { Cases } from "./pages/Cases";
import { Ctr } from "./pages/Ctr";
import { Customers } from "./pages/Customers";
import { Dashboard } from "./pages/Dashboard";
import { History } from "./pages/History";
import { Integration } from "./pages/Integration";
import { Network } from "./pages/Network";
import { Query } from "./pages/Query";
import { SanctionsAdmin } from "./pages/SanctionsAdmin";
import { Screening } from "./pages/Screening";
import { Settings } from "./pages/Settings";
import { SystemHealth } from "./pages/SystemHealth";
import { Transactions } from "./pages/Transactions";
import { Users } from "./pages/Users";
import { Watchlist } from "./pages/Watchlist";

// The standalone Documentation / Features pages bundle the whole docs/ snapshot
// (src/content/docs.generated.ts). Lazy-load them so that ~300 KB stays out of
// the main app chunk — analysts who never open docs never download it.
const Docs = lazy(() => import("./pages/Docs").then((m) => ({ default: m.Docs })));
const Features = lazy(() => import("./pages/Features").then((m) => ({ default: m.Features })));

/** Maps the active route to its page. */
function CurrentPage() {
  const { route } = useRouter();
  switch (route) {
    case "customers":
      return <Customers />;
    case "screening":
      return <Screening />;
    case "batch":
      return <Batch />;
    case "alerts":
      return <Alerts />;
    case "cases":
      return <Cases />;
    case "ctr":
      return <Ctr />;
    case "transactions":
      return <Transactions />;
    case "query":
      return <Query />;
    case "network":
      return <Network />;
    case "watchlist":
      return <Watchlist />;
    case "analytics":
      return <Analytics />;
    case "bi":
      return <BI />;
    case "history":
      return <History />;
    case "assistant-workspace":
      return <AssistantWorkspace />;
    case "users":
      return <Users />;
    case "integration":
      return <Integration />;
    case "assistant":
      return <AssistantAdmin />;
    case "sanctions":
      return <SanctionsAdmin />;
    case "system":
      return <SystemHealth />;
    case "settings":
      return <Settings />;
    case "dashboard":
    default:
      return <Dashboard />;
  }
}

/** Top-level layout switch. The Documentation and Features routes render as
 *  standalone pages (their own chrome, no app shell) — separate from the rest
 *  of the console but still inside the providers; everything else renders inside
 *  the AppShell. */
function Root() {
  const { route } = useRouter();
  if (route === "docs" || route === "features") {
    return (
      <Suspense fallback={<div className="docpage" aria-busy="true" />}>
        {route === "docs" ? <Docs /> : <Features />}
      </Suspense>
    );
  }
  return (
    <AppShell>
      <CurrentPage />
    </AppShell>
  );
}

export default function App() {
  return (
    <StoreProvider>
      <ToastProvider>
        <RouterProvider>
          <Root />
        </RouterProvider>
      </ToastProvider>
    </StoreProvider>
  );
}
