import { cx } from "../design-system";

/**
 * The pinggg! brand. The mark is a "p" that is also a speech bubble: a ping (the
 * dot) and its echoes, one ring for each g. The wordmark is drawn rather than typed,
 * so it looks the same whatever fonts a device has, and its g's fade like the rings.
 * Both take the text colour around them, so they follow the theme.
 *
 * public/favicon.svg and public/apple-touch-icon.png are the same mark: change them together.
 */
export const APP_NAME = "pinggg!";

/** The mark on its tile. `pulse` makes the echoes breathe, for a loading screen. */
export function LogoMark({ className = "h-11 w-11", pulse = false }: { className?: string; pulse?: boolean }) {
  return (
    <svg viewBox="0 0 48 48" className={cx("shrink-0 text-accent", className)} aria-hidden="true">
      <rect width="48" height="48" rx="13" fill="currentColor" />
      <g className="text-accent-fg" fill="none" stroke="currentColor" strokeWidth="4.2" strokeLinecap="round">
        <circle cx="19" cy="21" r="8.5" />
        <path d="M10.5 21v17" />
        <circle cx="19" cy="21" r="2.7" fill="currentColor" stroke="none" />
        <g className={pulse ? "motion-safe:animate-pulse" : undefined}>
          <path d="M29.8 11.3a14.5 14.5 0 0 1 0 19.4" opacity=".65" />
          <path d="M34.9 6.7a21.4 21.4 0 0 1 0 28.6" opacity=".35" />
        </g>
      </g>
    </svg>
  );
}

/** The name on its own, e.g. at the top of the chat list. Set its height with `className`. */
export function Wordmark({ className = "h-7" }: { className?: string }) {
  return (
    <svg viewBox="1 0 135.5 40" className={cx("w-auto shrink-0", className)} role="img" aria-label={APP_NAME} fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 12v25" />
      <circle cx="12" cy="20" r="8" />
      <path d="M28 12v16" />
      <circle cx="28" cy="4" r="3" fill="currentColor" stroke="none" />
      <path d="M36 28V12M36 20a8 8 0 0 1 16 0v8" />
      <G x={68} opacity={1} />
      <G x={92} opacity={0.6} />
      <G x={116} opacity={0.3} />
      <path d="M133 3v16" />
      <circle cx="133" cy="27.6" r="3" fill="currentColor" stroke="none" />
    </svg>
  );
}

// One path per letter, so a faded g is one even tone where its strokes meet.
const G = ({ x, opacity }: { x: number; opacity: number }) => <path opacity={opacity} d={`M${x + 8} 20a8 8 0 1 0-16 0a8 8 0 1 0 16 0M${x + 8} 12v17a8 8 0 0 1-14.55 4.59`} />;

/** Mark and name together, for the pages before the chats. */
export function Logo({ pulse }: { pulse?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <LogoMark pulse={pulse} />
      <Wordmark className="mt-1.5 h-8" />
    </div>
  );
}
