import type { ReactNode } from "react";
import { cx } from "../cx";

/** Small uppercase label above a heading. */
export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cx("text-[11px] font-bold uppercase tracking-[0.16em] text-fg-muted", className)}>{children}</p>;
}

const AVATAR_SIZES = {
  sm: "h-9 w-9 text-[11px]",
  md: "h-10 w-10 text-xs",
  lg: "h-12 w-12 text-sm",
};

interface AvatarProps {
  name: string;
  size?: keyof typeof AVATAR_SIZES;
  active?: boolean;
  online?: boolean;
  className?: string;
}

/**
 * Round initials tile for a person. `active` inverts it to the accent colour;
 * `online` adds a green presence dot.
 */
export function Avatar({ name, size = "md", active = false, online = false, className }: AvatarProps) {
  return (
    <span aria-hidden="true" className={cx("relative grid shrink-0 place-items-center rounded-full font-bold", AVATAR_SIZES[size], active ? "bg-accent text-accent-fg" : "bg-surface-strong text-fg", className)}>
      {name.slice(0, 2).toUpperCase()}
      {online && <span className="absolute bottom-0 right-0 h-3 w-3 rounded-full border-2 border-surface bg-success" />}
    </span>
  );
}
