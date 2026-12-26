const DAY_MS = 24 * 60 * 60 * 1000;

type DateInput = string | number | Date;

function startOfDay(value: DateInput): Date {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date;
}

/** Whole calendar days between `value` and today (0 = today). */
function daysAgo(value: DateInput): number {
  return Math.round((startOfDay(Date.now()).getTime() - startOfDay(value).getTime()) / DAY_MS);
}

/** Stable key for grouping messages by calendar day. */
export function dayKey(value: DateInput): string {
  return startOfDay(value).toDateString();
}

/** "2:45 PM" */
export function formatTime(value: DateInput): string {
  return new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Chat-list timestamp: the time today, then "Yesterday", the weekday, or a short date. */
export function formatListTime(value: DateInput): string {
  const days = daysAgo(value);
  if (days === 0) return formatTime(value);
  if (days === 1) return "Yesterday";
  if (days < 7) return new Date(value).toLocaleDateString([], { weekday: "long" });
  return new Date(value).toLocaleDateString([], { day: "numeric", month: "short", year: "2-digit" });
}

/** Divider label inside a conversation: "Today", "Yesterday", or a full date. */
export function formatDayLabel(value: DateInput): string {
  const days = daysAgo(value);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return new Date(value).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: days > 300 ? "numeric" : undefined });
}

/** A point in time with its day when it isn't today: "7:58 PM", "Yesterday, 7:58 PM". */
export function formatMoment(value: DateInput): string {
  return daysAgo(value) === 0 ? formatTime(value) : `${formatDayLabel(value)}, ${formatTime(value)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
