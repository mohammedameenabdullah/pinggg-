import { cx } from "../cx";
import { Icon, type IconName } from "./Icon";

export type DeliveryStatus = "pending" | "sent" | "delivered" | "read" | "failed";

// Delivery ticks for a sent message, in the order a message moves through them.
const STATUSES: Record<DeliveryStatus, { icon: IconName; label: string }> = {
  pending: { icon: "clock", label: "Sending" },
  sent: { icon: "check", label: "Sent" },
  delivered: { icon: "check-double", label: "Delivered" },
  read: { icon: "check-double", label: "Read" },
  failed: { icon: "alert", label: "Not sent" },
};

interface MessageStatusProps {
  status: DeliveryStatus;
  inBubble?: boolean;
  title?: string;
  className?: string;
}

/**
 * Receipt icon: clock → ✓ → ✓✓ → green ✓✓, or a red alert when sending failed.
 * Grey states inherit the surrounding text colour. Set `inBubble` when drawn on
 * a sent bubble so the read green uses the shade tuned for that background.
 * `title` overrides the default label, e.g. "Read at 7:58 PM".
 */
export function MessageStatus({ status, inBubble = false, title, className }: MessageStatusProps) {
  const { icon, label } = STATUSES[status];
  const colour = status === "read" ? (inBubble ? "text-bubble-out-read" : "text-success") : status === "failed" ? "text-danger" : "opacity-70";
  return (
    <span role="img" aria-label={title || label} title={title || label} className={cx("inline-flex shrink-0", colour, className)}>
      <Icon name={icon} className={status === "pending" || status === "failed" ? "h-3.5 w-3.5" : "h-4 w-4"} />
    </span>
  );
}
