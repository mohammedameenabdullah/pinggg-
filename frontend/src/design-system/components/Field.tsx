import type { InputHTMLAttributes, ReactNode } from "react";
import { cx } from "../cx";
import { Icon } from "./Icon";

const INPUT_BASE = "h-11 w-full min-w-0 border px-4 text-fg outline-none transition placeholder:text-fg-subtle";

const INPUT_VARIANTS = {
  outline: "border-line bg-surface focus:border-fg focus:ring-4 focus:ring-fg/10",
  filled: "border-transparent bg-surface-muted focus:border-line-strong focus:bg-surface",
};

const INPUT_SHAPES = {
  rounded: "rounded-control",
  pill: "rounded-full",
};

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  variant?: keyof typeof INPUT_VARIANTS;
  shape?: keyof typeof INPUT_SHAPES;
}

/** Text input. `outline` suits forms; `filled` suits inline boxes like a message composer. */
export function Input({ variant = "outline", shape = "rounded", className, ...props }: InputProps) {
  return <input className={cx(INPUT_BASE, INPUT_VARIANTS[variant], INPUT_SHAPES[shape], className)} {...props} />;
}

interface FieldProps extends InputProps {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
}

/** Labelled input with an optional hint line underneath. */
export function Field({ id, label, hint, ...inputProps }: FieldProps) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-semibold text-fg-muted">{label}</label>
      <Input id={id} {...inputProps} />
      {hint && <p className="text-xs text-fg-subtle">{hint}</p>}
    </div>
  );
}

/** Filled search box with a leading magnifier, for filtering lists. */
export function SearchInput({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={cx("relative", className)}>
      <Icon name="search" className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
      <input
        type="search"
        className="h-10 w-full min-w-0 rounded-control border border-transparent bg-surface-muted pl-10 pr-3 text-sm text-fg outline-none transition placeholder:text-fg-subtle focus:border-line-strong focus:bg-surface"
        {...props}
      />
    </div>
  );
}
