import type { ButtonHTMLAttributes } from "react";
import { cx } from "../cx";

const BASE =
  "inline-flex shrink-0 items-center justify-center font-semibold transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-fg/15 disabled:cursor-not-allowed disabled:opacity-60";

const VARIANTS = {
  primary: "bg-accent text-accent-fg hover:bg-accent/85",
  secondary: "border border-line bg-surface text-fg hover:bg-surface-muted",
  ghost: "text-fg-muted hover:bg-surface-muted hover:text-fg",
  danger: "bg-danger text-danger-fg hover:bg-danger/90",
};

const SIZES = {
  sm: "h-9 gap-1.5 px-3 text-xs",
  md: "h-11 gap-2 px-4 text-sm",
  "icon-sm": "h-9 w-9",
  icon: "h-11 w-11",
};

const SHAPES = {
  rounded: "rounded-control",
  pill: "rounded-full",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof VARIANTS;
  size?: keyof typeof SIZES;
  shape?: keyof typeof SHAPES;
}

export function Button({ variant = "primary", size = "md", shape = "rounded", type = "button", className, ...props }: ButtonProps) {
  return <button type={type} className={cx(BASE, VARIANTS[variant], SIZES[size], SHAPES[shape], className)} {...props} />;
}
