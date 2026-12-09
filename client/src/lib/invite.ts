/**
 * Invite links — the two things a person can share:
 *
 *   • a content link, e.g. a creator's public page or a single post;
 *   • the app itself, pointing at account creation (`/?invite=<username>`).
 *
 * The invite parameter is what turns a plain link into an invitation: the
 * landing page sees it, opens the sign-up card and names the person who sent
 * it. A content link carries it too, so someone who discovers a creator can
 * still join with that creator's name attached.
 *
 * Everything here is client-side: no account is created and no request is
 * sent until the recipient chooses to sign up.
 */

export type ShareOutcome = 'shared' | 'copied' | 'cancelled' | 'failed';

/** Usernames are at most 24 characters server-side; this is only a sanity cap. */
const MAX_INVITER_LENGTH = 32;

function cleanInviter(value?: string | null): string {
  return String(value ?? '').trim().slice(0, MAX_INVITER_LENGTH);
}

function tagged(url: URL, inviter?: string | null): URL {
  const name = cleanInviter(inviter);
  if (name) url.searchParams.set('invite', name);
  url.searchParams.set('utm_source', 'invite');
  url.searchParams.set('utm_medium', 'share');
  return url;
}

/** An absolute app URL on the current origin (production, TWA and desktop alike). */
export function appUrl(path = '/'): string {
  return new URL(path, window.location.origin).toString();
}

/** The "join Matchup" invite — opens the app and offers account creation. */
export function appInviteUrl(inviter?: string | null): string {
  const url = tagged(new URL('/', window.location.origin), inviter);
  // A named inviter is attribution; `join=1` makes the link open account
  // creation even when the sender is signed out and has no username to add.
  url.searchParams.set('join', '1');
  return url.toString();
}

/** A direct content invite — creator page, post, room or circle. */
export function contentInviteUrl(
  path: string,
  inviter?: string | null,
  extra?: Record<string, string>,
): string {
  const url = tagged(new URL(path, window.location.origin), inviter);
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}

export interface ShareMessage {
  title: string;
  text: string;
  url: string;
}

export function contentMessage(label: string, url: string): ShareMessage {
  return {
    title: label,
    text: `Check out ${label}:`,
    url,
  };
}

export function appMessage(url: string): ShareMessage {
  return {
    title: 'Join me on Matchup',
    text: 'Join me on Matchup — meet someone new on 1v1 video, follow creators and create your free account:',
    url,
  };
}

/** Copy text, with a textarea fallback for browsers without the async API. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export interface ShareResult {
  outcome: ShareOutcome;
  /** True when the content reached the clipboard as a fallback. */
  copied: boolean;
}

/**
 * Share through the OS sheet when the device has one (Android, iOS, desktop
 * Chrome). Cancelling the sheet is not an error and must not copy behind the
 * user's back. Everywhere else the link goes to the clipboard.
 */
export async function shareLink(message: ShareMessage): Promise<ShareResult> {
  let canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  if (canShare && typeof navigator.canShare === 'function') {
    try {
      canShare = navigator.canShare({ url: message.url });
    } catch {
      /* a canShare that throws is not a reason to skip the sheet */
      canShare = true;
    }
  }

  if (canShare) {
    try {
      await navigator.share(message);
      return { outcome: 'shared', copied: false };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { outcome: 'cancelled', copied: false };
      }
      /* A failed native share falls back to the clipboard rather than failing. */
    }
  }

  const copied = await copyText(`${message.text} ${message.url}`);
  return { outcome: copied ? 'copied' : 'failed', copied };
}

export type InviteChannel = 'whatsapp' | 'telegram' | 'x' | 'email' | 'sms';

/** Ready-made composer URLs so a share is two taps on every platform. */
export function channelUrl(channel: InviteChannel, message: ShareMessage, subject?: string): string {
  const text = `${message.text} ${message.url}`;
  switch (channel) {
    case 'whatsapp':
      return `https://wa.me/?text=${encodeURIComponent(text)}`;
    case 'telegram':
      return `https://t.me/share/url?url=${encodeURIComponent(message.url)}&text=${encodeURIComponent(message.text)}`;
    case 'x':
      return `https://x.com/intent/post?text=${encodeURIComponent(message.text)}&url=${encodeURIComponent(message.url)}`;
    case 'email':
      return `mailto:?subject=${encodeURIComponent(subject ?? message.title)}&body=${encodeURIComponent(text)}`;
    case 'sms':
      return `sms:?body=${encodeURIComponent(text)}`;
    default:
      return message.url;
  }
}

/** The name on an incoming invite link, or an empty string. */
export function readInviter(search = window.location.search): string {
  const params = new URLSearchParams(search);
  return cleanInviter(params.get('invite') ?? params.get('ref'));
}

/** True when a link asks the app to open account creation. */
export function hasJoinIntent(search = window.location.search): boolean {
  const params = new URLSearchParams(search);
  return params.get('join') === '1' || Boolean(readInviter(search));
}

/**
 * Remove the invite marker from the address bar after it has been handled.
 * Reloading a landing page should not re-open the sign-up card.
 */
export function clearInviteParam(): void {
  try {
    const url = new URL(window.location.href);
    if (
      !url.searchParams.has('invite') &&
      !url.searchParams.has('ref') &&
      !url.searchParams.has('join')
    ) {
      return;
    }
    url.searchParams.delete('invite');
    url.searchParams.delete('ref');
    url.searchParams.delete('join');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  } catch {
    /* history unavailable — the in-memory prompt state still prevents repeats */
  }
}
