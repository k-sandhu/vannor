import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { IconCheck, IconAlert, IconClose } from "./icons";

type ToastKind = "success" | "error" | "info";
/** Optional one-shot action (e.g. "Undo") rendered inside the toast. */
interface ToastAction {
  label: string;
  onClick: () => void;
}
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
  action?: ToastAction;
}

interface ToastApi {
  /** `action` is optional and backward-compatible — existing 1–2 arg calls are
   *  unchanged. An action gives the toast a little longer before it auto-hides. */
  toast: (message: string, kind?: ToastKind, action?: ToastAction) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [toasts, setToasts] = useState<Toast[]>([]);

  const dismiss = useCallback((id: number) => {
    setToasts((ts) => ts.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, kind: ToastKind = "success", action?: ToastAction) => {
      const id = nextId++;
      setToasts((ts) => [...ts, { id, message, kind, action }]);
      // Actionable toasts linger a bit so the user can reach the button.
      window.setTimeout(() => dismiss(id), action ? 6500 : 3200);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div
        className="pointer-events-none fixed bottom-4 end-4 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
        style={{ zIndex: "var(--z-toast)" }}
      >
        {toasts.map((item) => {
          const accent =
            item.kind === "error" ? "var(--red)" : item.kind === "info" ? "var(--brand)" : "var(--green)";
          return (
            <div
              key={item.id}
              // Errors must interrupt the screen reader (assertive); success/info
              // stay polite. An error toast is often the ONLY feedback for a
              // failed mutation (issue #361).
              role={item.kind === "error" ? "alert" : "status"}
              className="pointer-events-auto card flex items-start gap-2.5 px-3 py-2.5 text-sm"
              style={{ boxShadow: "var(--shadow-lg)", borderInlineStartWidth: 3, borderInlineStartColor: accent }}
            >
              <span className="mt-0.5 shrink-0" style={{ color: accent }}>
                {item.kind === "error" ? (
                  <IconAlert className="h-4 w-4" />
                ) : (
                  <IconCheck className="h-4 w-4" />
                )}
              </span>
              <span className="flex-1" style={{ color: "var(--ink)" }}>
                {item.message}
              </span>
              {item.action && (
                <button
                  type="button"
                  onClick={() => {
                    item.action!.onClick();
                    dismiss(item.id);
                  }}
                  className="shrink-0 lnk"
                  style={{ fontWeight: 600 }}
                >
                  {item.action.label}
                </button>
              )}
              <button
                type="button"
                onClick={() => dismiss(item.id)}
                className="shrink-0 muted hover:opacity-100"
                style={{ opacity: 0.6 }}
                aria-label={t("close")}
              >
                <IconClose className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  // Fall back to a no-op so components render outside the provider (e.g. tests).
  return ctx ?? { toast: () => {} };
}
