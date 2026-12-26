import {
  completeRecovery,
  completeRegistration,
  finishLink,
  RegistrationError,
  startLink,
  startRecovery,
  startRegistration,
  type Identity,
  type PendingLink,
  type PendingRecovery,
  type PendingRegistration,
} from "@network-chat/client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Field, FormMessage, Icon, Notice, ThemeToggle } from "../design-system";
import { deviceName as defaultName, get, post } from "../lib/device";
import { explain } from "../lib/errors";
import { phone } from "../lib/phone";
import { useBack } from "../lib/useBack";
import { Logo } from "./Brand";

/**
 * Getting this browser an identity. There are no passwords: a device *is* its
 * key pair, made here, with only the public half sent (SPEC.md §11). Either
 * register a new account (an emailed code proves the address), link this
 * browser to an account another device already has (SPEC.md §5.8), or recover
 * an account whose devices are lost, with another emailed code (§5.10).
 */
type Step = "register" | "verify" | "link" | "linking" | "recover" | "recover-verify";

const COPY: Record<Step, { title: string; intro: string; button: string }> = {
  register: { title: "Create account", intro: "Pick a username and confirm your email. There's no password to remember.", button: "Create account" },
  verify: { title: "Check your email", intro: "Enter the 6-digit code we sent you.", button: "Continue" },
  link: { title: "Link this device", intro: "Use the account you already have on another device.", button: "Link this device" },
  linking: { title: "Approve this device", intro: "Your main device is showing a code. If it's the same as this one, approve it there.", button: "" },
  recover: { title: "Recover account", intro: "Lost your device or cleared your browser? Get your account and groups back with a code sent to your email.", button: "Email me a code" },
  "recover-verify": { title: "Check your email", intro: "Enter the 6-digit code we sent you.", button: "Recover my account" },
};

/** On a phone, recovering an account also brings back the chats saved there, so it's called signing in. */
const PHONE_COPY: typeof COPY = {
  ...COPY,
  recover: { title: "Sign in", intro: "Get your account, groups and saved chats back with a code sent to your email.", button: "Email me a code" },
  "recover-verify": { ...COPY["recover-verify"], button: "Sign in" },
};

/** The other ways in, offered under the form. */
const WAYS = [
  { question: "New here?", answer: "Create an account", step: "register", covers: ["register", "verify"] },
  { question: "Signed in on another device?", answer: "Link this device", step: "link", covers: ["link", "linking"] },
  { question: "Lost your device or cleared your browser?", answer: "Recover your account", step: "recover", covers: ["recover", "recover-verify"] },
] satisfies { question: string; answer: string; step: Step; covers: Step[] }[];
const PHONE_WAYS = WAYS.map((way) => (way.step === "recover" ? { ...way, question: "Reinstalled, or lost your old phone?", answer: "Sign in with your email" } : way));

/** `returning`: this phone has saved chats, so start with signing in rather than signing up. */
export function Welcome({ returning = false, onReady }: { returning?: boolean; onReady: (identity: Identity) => Promise<void> }) {
  const [step, setStep] = useState<Step>(returning ? "recover" : "register");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [deviceName, setDeviceName] = useState(defaultName);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<PendingRegistration | null>(null);
  const [recovery, setRecovery] = useState<PendingRecovery | null>(null);
  const [link, setLink] = useState<PendingLink | null>(null);
  const [error, setError] = useState("");
  const [emailTaken, setEmailTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  const copy = (phone ? PHONE_COPY : COPY)[step];
  const elsewhere = (phone ? PHONE_WAYS : WAYS).filter((way) => !(way.covers as Step[]).includes(step));
  const ready = useRef(onReady);
  ready.current = onReady;

  async function attempt(action: () => Promise<void>) {
    setError("");
    setEmailTaken(false);
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      setError(explain(failure));
      setEmailTaken(failure instanceof RegistrationError && failure.code === "EMAIL_TAKEN");
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void attempt(async () => {
      if (step === "register") {
        setPending(await startRegistration(post(), { username: username.trim(), email: email.trim(), deviceName: defaultName() }));
        setCode("");
        setStep("verify");
      } else if (step === "verify" && pending) {
        await onReady(await completeRegistration(post(), pending, code));
      } else if (step === "recover") {
        setRecovery(await startRecovery(post(), { email: email.trim(), deviceName: defaultName() }));
        setCode("");
        setStep("recover-verify");
      } else if (step === "recover-verify" && recovery) {
        await onReady(await completeRecovery(post(), recovery, code));
      } else if (step === "link") {
        setLink(await startLink(post(), code, deviceName.trim() || defaultName()));
        setStep("linking");
      }
    });
  }

  // Linking: poll until the primary device approves (or the request expires).
  useEffect(() => {
    if (step !== "linking" || !link) return;
    let stopped = false;
    finishLink(get(), link, { pollMs: 1_000 })
      .then(async (identity) => {
        if (!stopped) await ready.current(identity);
      })
      .catch((failure) => {
        if (stopped) return;
        setError(explain(failure));
        setStep("link");
      });
    return () => {
      stopped = true;
    };
  }, [step, link]);

  function switchTo(next: Step) {
    setStep(next);
    setError("");
    setEmailTaken(false);
    setCode("");
  }

  const previous: Partial<Record<Step, Step>> = { verify: "register", "recover-verify": "recover", linking: "link", link: "register", ...(returning ? { register: "recover" } : { recover: "register" }) };
  const back = previous[step];
  useBack(() => back && switchTo(back), Boolean(back));

  return (
    <main className="relative grid min-h-dvh place-items-center p-6 pt-[max(1.5rem,env(safe-area-inset-top))]">
      <ThemeToggle className="absolute right-4 top-[calc(1rem+env(safe-area-inset-top))]" />
      <section className="w-full max-w-md rounded-panel border border-line bg-surface p-8 shadow-panel sm:p-11">
        <div className="mb-8"><Logo /></div>
        <h1 className="text-4xl font-black tracking-[-0.04em]">{copy.title}</h1>
        <p className="mt-3 leading-6 text-fg-muted">{copy.intro}</p>

        {step === "linking" && link ? (
          <div className="mt-8 space-y-5">
            <div className="rounded-card border border-line bg-surface-muted p-5 text-center font-mono text-2xl tracking-[0.2em]" aria-label="Code to compare">{link.fingerprint}</div>
            <p className="text-sm leading-6 text-fg-muted" role="status">Waiting for approval…</p>
            <Button variant="secondary" onClick={() => switchTo("link")} className="w-full">Cancel</Button>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-8 space-y-4">
            {step === "register" && (
              <Field id="username" label="Username" value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={32} pattern="[A-Za-z0-9_.\-]+" placeholder="e.g. alice" autoComplete="username" hint="3–32 letters, numbers, dots, underscores or hyphens. Others find you by it." required />
            )}
            {(step === "register" || step === "recover") && (
              <Field id="email" label="Email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" hint={step === "recover" ? "The address you signed up with." : undefined} required />
            )}
            {(step === "verify" || step === "recover-verify") && (
              <Field id="code" label="Code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} pattern="\d{6}" maxLength={6} placeholder="123456" hint="It can take a minute. Check your spam folder too, or go back to get a new code." required autoFocus />
            )}
            {step === "link" && (
              <Field id="link-code" label="Link code" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="ABCDE-FGHJK" autoComplete="off" hint="On the device you signed up with, open your account (your initials, top left) and choose “Link a device”." required autoFocus />
            )}
            {step === "link" && (
              <Field id="device-name" label="Device name" value={deviceName} onChange={(event) => setDeviceName(event.target.value)} maxLength={64} hint="So you can recognise it in your list of devices." />
            )}
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "One moment…" : copy.button}
              {!busy && <Icon name="arrow" className="h-4 w-4" />}
            </Button>
            <FormMessage tone="danger">{error}</FormMessage>
            {(step === "verify" || step === "recover-verify") && (
              <Button variant="secondary" onClick={() => switchTo(step === "verify" ? "register" : "recover")} className="w-full">Go back</Button>
            )}
            {emailTaken && (
              <Button variant="secondary" onClick={() => switchTo("recover")} className="w-full">{phone ? "Sign in to that account" : "Recover that account"}</Button>
            )}
          </form>
        )}

        {step === "register" && (
          <div className="mt-2">
            <Notice>
              <p className="text-xs leading-5">Your chats are kept <strong>only on your devices</strong>. {phone ? "A locked copy is saved on this phone, so you can get them back if you reinstall." : "If you clear this browser's data, you can get your account back by email, but not your messages."}</p>
            </Notice>
          </div>
        )}
        {(step === "recover" || step === "recover-verify") && (
          <div className="mt-2">
            <Notice>
              <p className="text-xs leading-5">
                You get your username and groups back{phone ? <>. If your chats are <strong>saved on this phone</strong>, you can restore them next.</> : <>, but <strong>not your old messages</strong>.</>}{" "}
                Your other devices are signed out, and your contacts are asked to check it's really you.
              </p>
            </Notice>
          </div>
        )}
        <div className="mt-5 space-y-2 border-t border-line pt-5 text-center text-sm text-fg-muted">
          {elsewhere.map(({ question, answer, step: next }) => (
            <p key={next}>
              {question}{" "}
              <button type="button" onClick={() => switchTo(next)} className="font-bold text-fg underline-offset-4 hover:underline">{answer}</button>
            </p>
          ))}
        </div>
      </section>
    </main>
  );
}
