/**
 * Invite sheet — the one place where a share is either:
 *
 *   • a direct link to what is on screen (a creator's page, a post, a room);
 *   • or an invitation to Matchup itself, aimed at account creation.
 *
 * Native share first (Android/iOS/desktop Chrome), then copy, then the
 * messaging apps people actually use. It is deliberately a sheet rather than
 * a page: sharing should never take someone away from the content they were
 * looking at.
 */
import { useEffect, useMemo, useState } from 'react';
import type { AccountUser } from '../types';
import {
  appInviteUrl,
  appMessage,
  channelUrl,
  contentInviteUrl,
  contentMessage,
  copyText,
  shareLink,
  type InviteChannel,
} from '../lib/invite';
import { CheckIcon, CopyIcon, LinkIcon, ShareIcon } from './icons';

export interface InviteTarget {
  /** Short label in the sheet: "@jane", "this post". */
  heading: string;
  /** The phrase used in share text: "@jane on Matchup". */
  label: string;
  /** Relative app path: "/creator/12", "/post/7". */
  path: string;
}

export interface InviteSheetProps {
  open: boolean;
  onClose: () => void;
  account: AccountUser | null;
  /** The content being looked at, when there is some. */
  target?: InviteTarget | null;
}

type Mode = 'content' | 'join';
type Status = { tone: 'ok' | 'bad'; text: string } | null;

const CHANNELS: { id: InviteChannel; label: string }[] = [
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'x', label: 'X / Twitter' },
  { id: 'email', label: 'Email' },
  { id: 'sms', label: 'SMS' },
];

export default function InviteSheet({ open, onClose, account, target }: InviteSheetProps) {
  const [mode, setMode] = useState<Mode>(target ? 'content' : 'join');
  const [status, setStatus] = useState<Status>(null);
  const [copied, setCopied] = useState(false);

  // Reopening on another creator/post must not inherit the previous choice.
  useEffect(() => {
    if (!open) return;
    setMode(target ? 'content' : 'join');
    setStatus(null);
    setCopied(false);
  }, [open, target?.path]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  const inviter = account?.username ?? null;
  const contentUrl = useMemo(
    () => (target ? contentInviteUrl(target.path, inviter) : null),
    [target?.path, inviter],
  );
  const joinUrl = useMemo(() => appInviteUrl(inviter), [inviter]);

  if (!open) return null;

  const activeUrl = mode === 'content' && contentUrl ? contentUrl : joinUrl;
  const message =
    mode === 'content' && target
      ? contentMessage(target.label, activeUrl)
      : appMessage(activeUrl);

  async function copy() {
    const ok = await copyText(activeUrl);
    setCopied(ok);
    setStatus(
      ok
        ? { tone: 'ok', text: 'Link copied — paste it anywhere.' }
        : { tone: 'bad', text: 'Could not copy. Select the link above instead.' },
    );
    if (ok) window.setTimeout(() => setCopied(false), 1800);
  }

  async function share() {
    const result = await shareLink(message);
    if (result.outcome === 'shared') {
      setStatus({ tone: 'ok', text: 'Shared.' });
      onClose();
    } else if (result.outcome === 'copied') {
      setCopied(true);
      setStatus({ tone: 'ok', text: 'No share sheet here — the link is copied instead.' });
    } else if (result.outcome === 'failed') {
      setStatus({ tone: 'bad', text: 'Could not share. Select the link above and copy it.' });
    }
  }

  return (
    <div
      className="fixed inset-0 z-[75] flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="invite-title"
        className="card max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-b-none p-0 sm:rounded-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div>
            <h2 id="invite-title" className="text-base font-bold text-ink">
              Invite people
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {inviter
                ? `Your link tells them @${inviter} sent it.`
                : 'Share the app or the page you are looking at.'}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close invite"
            className="rounded-lg p-1.5 text-xl leading-none text-muted transition-colors hover:bg-white/5 hover:text-ink"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {target && (
            <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-white/5 p-1">
              <button
                type="button"
                aria-pressed={mode === 'content'}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  mode === 'content' ? 'bg-accent text-black' : 'text-muted hover:text-ink'
                }`}
                onClick={() => {
                  setMode('content');
                  setStatus(null);
                  setCopied(false);
                }}
              >
                This page
              </button>
              <button
                type="button"
                aria-pressed={mode === 'join'}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  mode === 'join' ? 'bg-accent text-black' : 'text-muted hover:text-ink'
                }`}
                onClick={() => {
                  setMode('join');
                  setStatus(null);
                  setCopied(false);
                }}
              >
                Join Matchup
              </button>
            </div>
          )}

          <div className="rounded-xl border border-white/10 bg-surface-3/60 p-3">
            <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
              <LinkIcon className="h-4 w-4 text-accent" />
              {mode === 'content' && target ? target.heading : 'Create your Matchup account'}
            </p>
            <div className="mt-2 flex gap-2">
              <input
                className="field min-w-0 flex-1 text-xs"
                readOnly
                value={activeUrl}
                aria-label="Invite link"
                onFocus={(event) => event.currentTarget.select()}
              />
              <button
                type="button"
                className="btn btn-ghost shrink-0 px-3 py-2 text-xs"
                onClick={() => void copy()}
                aria-label="Copy invite link"
              >
                {copied ? <CheckIcon className="h-4 w-4 text-ok" /> : <CopyIcon className="h-4 w-4" />}
                <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-muted">
              {mode === 'content'
                ? 'Opens this page directly. They can sign up from there whenever they are ready.'
                : 'Opens Matchup and offers a free account. Existing accounts just sign in.'}
            </p>
          </div>

          <button
            type="button"
            className="btn btn-primary w-full"
            onClick={() => void share()}
          >
            <ShareIcon className="h-4 w-4" />
            Share link
          </button>

          <div>
            <p className="label">Send it with</p>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {CHANNELS.map((channel) => (
                <a
                  key={channel.id}
                  href={channelUrl(channel.id, message, message.title)}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-ghost justify-center px-3 py-2 text-xs"
                >
                  {channel.label}
                </a>
              ))}
            </div>
          </div>

          {status && (
            <p
              className={`rounded-xl border px-3 py-2 text-xs ${
                status.tone === 'ok'
                  ? 'border-ok/30 bg-ok/10 text-ok'
                  : 'border-danger/30 bg-danger/10 text-danger'
              }`}
              role="status"
            >
              {status.text}
            </p>
          )}

          <p className="text-[11px] leading-relaxed text-muted">
            Invites only send a link — they never create an account or charge anyone.
          </p>
        </div>
      </div>
    </div>
  );
}
