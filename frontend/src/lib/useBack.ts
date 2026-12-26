import { useEffect, useRef } from "react";
import { onBack } from "./phone";

/** While `active`, the phone's back button calls `close` instead of leaving the app. */
export function useBack(close: () => void, active = true): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => (active ? onBack(() => latest.current()) : undefined), [active]);
}
