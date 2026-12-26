import type { ReactNode } from "react";
import { cx } from "../cx";

// Small status elements. `tone` is always one of "neutral", "success", or
// "danger": the only places green and red appear in the interface.

export type Tone = "neutral" | "success" | "danger";

const DOT_TONES: Record<Tone, string> = {
  neutral: "bg-fg-subtle",
  success: "bg-success",
  danger: "bg-danger",
};

const NOTICE_TONES: Record<Tone, string> = {
  neutral: "border-line bg-surface-muted text-fg-muted",
  success: "border-success/25 bg-success/5 text-success",
  danger: "border-danger/25 bg-danger/5 text-danger",
};

const MESSAGE_TONES: Record<Tone, string> = {
  neutral: "text-fg-subtle",
  success: "text-success",
  danger: "text-danger",
};

export function StatusDot({ tone = "neutral", className }: { tone?: Tone; className?: string }) {
  return <span aria-hidden="true" className={cx("inline-block h-1.5 w-1.5 shrink-0 rounded-full", DOT_TONES[tone], className)} />;
}

/** Round accent pill with a number, e.g. unread messages. Renders nothing for 0. */
export function CountBadge({ count, label }: { count: number; label?: string }) {
  if (!count) return null;
  return (
    <span aria-label={label} className="grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-accent px-1.5 text-[11px] font-bold leading-none text-accent-fg">
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** Boxed block of explanatory text, e.g. a warning before a destructive action. */
export function Notice({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <div className={cx("rounded-card border p-4 text-sm leading-6", NOTICE_TONES[tone])}>{children}</div>;
}

const MESSAGE_SIZES = {
  sm: "min-h-5 text-sm",
  xs: "min-h-4 text-xs",
};

interface FormMessageProps {
  tone?: Tone;
  size?: keyof typeof MESSAGE_SIZES;
  children?: ReactNode;
  className?: string;
}

/** One line of form feedback. Keeps its height when empty so layouts don't jump. */
export function FormMessage({ tone = "neutral", size = "sm", children, className }: FormMessageProps) {
  return (
    <p role={tone === "danger" ? "alert" : "status"} className={cx(MESSAGE_SIZES[size], MESSAGE_TONES[tone], className)}>
      {children}
    </p>
  );
}
