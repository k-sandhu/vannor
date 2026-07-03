import { useCallback, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, Modal } from "./ui";

/** Themed, translatable, focus-managed confirmation dialog — the in-app
 *  replacement for `window.confirm`. Renders through the shared `Modal`
 *  primitive (centred card on the drawer overlay/scrim), so it inherits the
 *  same Escape, Tab focus-trap and focus-return as every other overlay. Escape
 *  and the overlay both cancel; the confirm button takes focus on open via
 *  `initialFocusRef`. Destructive actions pass `danger` for the danger variant.
 *
 *  Controlled: render it while a decision is pending and wire `onConfirm` /
 *  `onCancel`. For the common imperative case use the `useConfirm` hook. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const confirmRef = useRef<HTMLButtonElement>(null);

  return (
    <Modal
      title={title}
      onClose={onCancel}
      initialFocusRef={confirmRef}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {cancelLabel ?? t("cancel")}
          </Button>
          <button
            ref={confirmRef}
            type="button"
            className={`btn ${danger ? "danger" : "primary"}`}
            onClick={onConfirm}
          >
            {confirmLabel ?? t("confirm")}
          </button>
        </>
      }
    >
      {message != null && <div className="confirm-msg">{message}</div>}
    </Modal>
  );
}

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

/** Ergonomic imperative confirm. Returns `[confirm, dialog]`:
 *  - `confirm(opts)` opens the dialog and resolves to `true`/`false`.
 *  - `dialog` is the element to render once in the component tree.
 *
 *  Usage:
 *    const [confirm, confirmDialog] = useConfirm();
 *    if (!(await confirm({ title: t("wlDeactivateConfirm"), danger: true }))) return;
 *    …
 *    return (<>… {confirmDialog}</>); */
export function useConfirm(): [(opts: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const confirm = useCallback(
    (opts: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setPending({ ...opts, resolve });
      }),
    [],
  );

  const settle = useCallback(
    (ok: boolean) => {
      setPending((p) => {
        p?.resolve(ok);
        return null;
      });
    },
    [],
  );

  const dialog = pending ? (
    <ConfirmDialog
      title={pending.title}
      message={pending.message}
      confirmLabel={pending.confirmLabel}
      cancelLabel={pending.cancelLabel}
      danger={pending.danger}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  ) : null;

  return [confirm, dialog];
}
