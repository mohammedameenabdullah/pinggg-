import type { NcpClient, StoredMessage } from "@network-chat/client";
import { useEffect, useState } from "react";
import { cx, Icon, MessageStatus } from "../design-system";
import { explain, explainCode } from "../lib/errors";
import { formatBytes, formatTime } from "../lib/format";
import { describeEvent, nameOf, statusOf, statusTitle } from "../lib/messages";
import { saveFile } from "../lib/phone";
import type { Transfer } from "./ChatApp";

/** Images up to this size are downloaded and shown as soon as they're on screen. */
const AUTO_PREVIEW_BYTES = 3 * 1024 * 1024;

/** A membership or key change, centred in the timeline. */
export function SystemLine({ client, message }: { client: NcpClient; message: StoredMessage }) {
  const warning = message.system?.event === "safety-number-changed";
  return (
    <div className="my-2 flex justify-center">
      <span className={cx("max-w-[85%] rounded-full border px-3 py-1 text-center text-[11px] font-semibold", warning ? "border-danger/30 bg-danger/5 text-danger" : "border-line bg-surface text-fg-muted")}>
        {message.system ? describeEvent(client, message.system) : message.text}
      </span>
    </div>
  );
}

interface AttachmentProps {
  message: StoredMessage;
  sent: boolean;
  transfer?: Transfer;
  preview?: string;
  onFetchFile: (message: StoredMessage) => Promise<string>;
}

function AttachmentView({ message, sent, transfer, preview, onFetchFile }: AttachmentProps) {
  const file = message.attachment!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const image = file.contentType.startsWith("image/");
  const uploading = sent && !file.mediaId && message.status !== "failed";

  async function fetchFile(save: boolean) {
    setBusy(true);
    setError("");
    try {
      const url = await onFetchFile(message);
      if (save) await saveFile(url, file.fileName, file.contentType);
    } catch (failure) {
      setError(explain(failure));
    } finally {
      setBusy(false);
    }
  }

  // Small images load by themselves (each a few ranged GETs, then a digest check and decryption).
  useEffect(() => {
    if (image && !preview && file.mediaId && file.size <= AUTO_PREVIEW_BYTES && !busy && !error) void fetchFile(false);
  }, [image, preview, file.mediaId]); // eslint-disable-line react-hooks/exhaustive-deps

  const progress = transfer && transfer.total ? Math.min(100, Math.round((transfer.done / transfer.total) * 100)) : 0;
  return (
    <div className="min-w-0 flex-1">
      {image && preview && (
        <button type="button" onClick={() => void fetchFile(true)} title={`Save ${file.fileName}`} className="mb-1 block overflow-hidden rounded-control">
          <img src={preview} alt={file.fileName} className="max-h-72 w-auto max-w-full object-contain" />
        </button>
      )}
      <div className="flex items-center gap-2 py-1">
        <Icon name="attachment" className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 break-all font-semibold">
          {file.fileName} <span className="font-normal opacity-70">({formatBytes(file.size)})</span>
        </span>
        {!uploading && file.mediaId && (
          <button type="button" onClick={() => void fetchFile(true)} disabled={busy} aria-label={`Download ${file.fileName}`} title="Download" className="shrink-0 rounded-full p-1 opacity-80 hover:opacity-100 disabled:opacity-40">
            <Icon name="download" className="h-4 w-4" />
          </button>
        )}
      </div>
      {(uploading || (busy && transfer?.direction === "down")) && (
        <div className="mb-1">
          <div className="relative h-1 overflow-hidden rounded-full" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
            <div className="absolute inset-0 bg-current opacity-20" />
            <div className="relative h-full rounded-full bg-current transition-[width]" style={{ width: `${progress}%` }} />
          </div>
          <p className="mt-0.5 text-[10px] opacity-70">{uploading ? (transfer ? `Uploading ${progress}%` : "Preparing…") : `Downloading ${progress}%`}</p>
        </div>
      )}
      {error && <p className="text-[11px] font-semibold text-danger">{error}</p>}
    </div>
  );
}

interface MessageBubbleProps {
  client: NcpClient;
  message: StoredMessage;
  group: boolean;
  groupStart: boolean;
  transfer?: Transfer;
  preview?: string;
  onFetchFile: (message: StoredMessage) => Promise<string>;
  onInfo?: (message: StoredMessage) => void;
}

/**
 * One message. `groupStart` marks the first of a run from one sender: it gets
 * the tail corner and, in groups, the sender's name. Sent messages carry
 * receipt ticks; in a group they open "message info".
 */
export function MessageBubble({ client, message, group, groupStart, transfer, preview, onFetchFile, onInfo }: MessageBubbleProps) {
  const sent = message.direction === "out";
  return (
    <div className={cx("flex flex-col", sent ? "items-end" : "items-start", groupStart ? "mt-3" : "mt-0.5")}>
      <div
        className={cx(
          "max-w-[80%] rounded-card px-3 py-1.5 text-sm leading-6 sm:max-w-[65%]",
          sent ? "bg-bubble-out text-bubble-out-fg" : "border border-line bg-bubble-in text-fg",
          groupStart && (sent ? "rounded-tr-sm" : "rounded-tl-sm"),
        )}
      >
        {group && !sent && groupStart && <p className="text-xs font-bold opacity-80">{nameOf(client, message.senderAccount)}</p>}
        {message.attachment && <AttachmentView message={message} sent={sent} transfer={transfer} preview={preview} onFetchFile={onFetchFile} />}
        <div className="flex flex-wrap items-end justify-end gap-x-3">
          {message.undecryptable ? (
            <span className="flex min-w-0 flex-1 items-center gap-1.5 italic opacity-70">
              <Icon name="alert" className="h-4 w-4 shrink-0" />
              This message couldn't be opened
            </span>
          ) : (
            message.text && <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{message.text}</span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1 pb-0.5">
            <time className="text-[10px] leading-4 opacity-60">{formatTime(message.time)}</time>
            {sent &&
              (onInfo ? (
                <button type="button" onClick={() => onInfo(message)} className="rounded-full" aria-label="Message info">
                  <MessageStatus status={statusOf(message)} title={statusTitle(message)} inBubble />
                </button>
              ) : (
                <MessageStatus status={statusOf(message)} title={statusTitle(message)} inBubble />
              ))}
          </span>
        </div>
      </div>
      {message.status === "failed" && <p className="mt-1 max-w-[80%] px-1 text-right text-[11px] font-semibold text-danger">{["Not sent.", explainCode(message.errorCode)].filter(Boolean).join(" ")}</p>}
    </div>
  );
}
