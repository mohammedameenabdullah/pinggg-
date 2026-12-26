import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Button, Icon, Input } from "../design-system";
import { formatBytes } from "../lib/format";

interface MessageComposerProps {
  /** Resolves true when the message was accepted. */
  onSend: (text: string) => Promise<boolean>;
  /** A picked file, with the box's text as its caption. */
  onSendFile: (file: File, caption: string) => Promise<boolean>;
  onTyping: (active: boolean) => void;
  disabled?: boolean;
  disabledReason?: string;
}

/**
 * Attach, type, send. Typing notices are best effort (SPEC.md §6): "typing"
 * at most every 3 s while keys are pressed, "stopped" after 4 s of quiet or
 * on send.
 */
export function MessageComposer({ onSend, onSendFile, onTyping, disabled = false, disabledReason }: MessageComposerProps) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);
  const quiet = useRef<ReturnType<typeof setTimeout> | null>(null);

  function stopTyping() {
    if (quiet.current) clearTimeout(quiet.current);
    quiet.current = null;
    if (lastTyping.current) onTyping(false);
    lastTyping.current = 0;
  }
  useEffect(() => stopTyping, []); // eslint-disable-line react-hooks/exhaustive-deps

  function change(value: string) {
    setText(value);
    if (!value) return stopTyping();
    if (Date.now() - lastTyping.current > 3_000) {
      lastTyping.current = Date.now();
      onTyping(true);
    }
    if (quiet.current) clearTimeout(quiet.current);
    quiet.current = setTimeout(stopTyping, 4_000);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || sending) return;
    const content = text.trim();
    if (!file && !content) return;
    setSending(true);
    stopTyping();
    try {
      if (file ? await onSendFile(file, content) : await onSend(content)) {
        setText("");
        setFile(null);
      }
    } finally {
      setSending(false);
    }
  }

  function pick(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.target.files?.[0] ?? null);
    event.target.value = "";
  }

  return (
    <div className="shrink-0 border-t border-line bg-surface">
      {file && (
        <div className="flex items-center gap-3 border-b border-line px-4 py-2 text-sm">
          <Icon name="attachment" className="h-4 w-4 shrink-0 text-fg-muted" />
          <span className="min-w-0 flex-1 truncate"><strong>{file.name}</strong> <span className="text-fg-subtle">({formatBytes(file.size)})</span></span>
          <Button variant="ghost" size="icon-sm" onClick={() => setFile(null)} aria-label="Remove the file"><Icon name="close" className="h-4 w-4" /></Button>
        </div>
      )}
      <form onSubmit={submit} className="flex items-center gap-1.5 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 sm:px-4">
        <input ref={fileInput} type="file" hidden onChange={pick} />
        <Button variant="ghost" size="icon" onClick={() => fileInput.current?.click()} disabled={disabled} aria-label="Attach a file" title="Attach a file">
          <Icon name="attachment" />
        </Button>
        <Input
          variant="filled"
          shape="pill"
          value={text}
          onChange={(event) => change(event.target.value)}
          disabled={disabled}
          maxLength={8000}
          autoComplete="off"
          placeholder={disabled ? disabledReason : file ? "Add a caption" : "Type a message"}
          aria-label={file ? "Caption" : "Message"}
        />
        <Button type="submit" size="icon" shape="pill" disabled={disabled || sending || (!text.trim() && !file)} aria-label="Send" title="Send">
          <Icon name="send" />
        </Button>
      </form>
    </div>
  );
}
