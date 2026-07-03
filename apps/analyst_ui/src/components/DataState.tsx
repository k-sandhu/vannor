import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui";

/** Wraps server-backed content with loading / error / empty handling.
 *  - while loading with no data yet → skeleton placeholder rows (no layout
 *    shift, no jarring centred spinner)
 *  - on error → message + retry
 *  - otherwise → children (the `empty` flag lets the caller render its own
 *    empty-state once load succeeded with no rows).
 *
 *  `skeletonRows` hints how many placeholder lines to show so the loading
 *  state roughly matches the incoming list (defaults to a sensible 5). */
export function DataState({
  loading,
  error,
  onRetry,
  empty = false,
  skeletonRows = 5,
  children,
}: {
  loading: boolean;
  error: string | null;
  onRetry?: () => void;
  empty?: boolean;
  skeletonRows?: number;
  children: ReactNode;
}) {
  const { t } = useTranslation();

  if (error) {
    return (
      <div
        className="note red"
        style={{ flexDirection: "column", alignItems: "center", textAlign: "center", padding: "28px 16px" }}
      >
        <p style={{ fontWeight: 600 }}>{t("loadError")}</p>
        <p className="mono" style={{ fontSize: 11, opacity: 0.8 }}>
          {error}
        </p>
        {onRetry && (
          <Button variant="secondary" onClick={onRetry} className="sm">
            {t("retry")}
          </Button>
        )}
      </div>
    );
  }

  if (loading && empty) {
    return (
      <div className="skel" role="status" aria-busy="true" aria-label={t("loading")}>
        {Array.from({ length: Math.max(1, skeletonRows) }).map((_, i) => (
          <div key={i} className="skel-row" aria-hidden="true">
            <span className="skel-bar" style={{ width: "32%" }} />
            <span className="skel-bar" style={{ width: "22%" }} />
            <span className="skel-bar" style={{ width: "16%" }} />
          </div>
        ))}
      </div>
    );
  }

  return <>{children}</>;
}
