import { useState } from "react";
import { Button, FormMessage, ThemeToggle } from "../design-system";
import { explain } from "../lib/errors";
import { APP_NAME, Logo } from "./Brand";

/** The moment before the chats are open. */
export function Splash() {
  return (
    <main className="grid min-h-dvh place-items-center" role="status" aria-label={`Opening ${APP_NAME}`}>
      <Logo pulse />
    </main>
  );
}

/** A whole-page message: open in another tab, signed out, can't start. */
interface StatusScreenProps {
  title: string;
  body: string;
  action?: { label: string; run: () => Promise<void> };
}

export function StatusScreen({ title, body, action }: StatusScreenProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <main className="relative grid min-h-dvh place-items-center p-6">
      <ThemeToggle className="absolute right-4 top-[calc(1rem+env(safe-area-inset-top))]" />
      <section className="w-full max-w-md rounded-panel border border-line bg-surface p-8 shadow-panel sm:p-11">
        <div className="mb-8"><Logo /></div>
        <h1 className="text-3xl font-black tracking-[-0.04em]">{title}</h1>
        <p className="mt-3 leading-6 text-fg-muted">{body}</p>
        {action && (
          <div className="mt-7">
            <Button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await action.run();
                } catch (failure) {
                  setError(explain(failure));
                  setBusy(false);
                }
              }}
            >
              {action.label}
            </Button>
            <FormMessage tone="danger" className="mt-3">{error}</FormMessage>
          </div>
        )}
      </section>
    </main>
  );
}
