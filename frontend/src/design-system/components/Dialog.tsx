import { useEffect, useRef, type ReactNode } from "react";
import { cx } from "../cx";

interface DialogProps {
  onClose: () => void;
  labelledBy: string;
  className?: string;
  children: ReactNode;
}

/**
 * Modal built on the native <dialog> element, which supplies focus trapping,
 * Escape-to-close, and an inert background. Render it only while open; it
 * opens on mount and calls `onClose` on Escape or a backdrop click.
 *
 * showModal() focuses the first focusable element (often the close button)
 * and ignores React's `autoFocus`, so mark the field to start in with
 * `data-autofocus`.
 */
export function Dialog({ onClose, labelledBy, className, children }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      dialog.current.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={labelledBy}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClose={onClose}
      onClick={(event) => { if (event.target === dialog.current) onClose(); }}
      className="w-[calc(100%-2.5rem)] max-w-md rounded-panel border border-line bg-surface text-fg shadow-overlay backdrop:bg-black/50 backdrop:backdrop-blur-sm"
    >
      <div className={cx("p-7", className)}>{children}</div>
    </dialog>
  );
}
