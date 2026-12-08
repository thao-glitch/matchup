import { useState } from 'react';
import type { Post } from '../types/social';
import { mediaSrc } from '../lib/mediaUrl';
import MediaImg from './MediaImg';
import { EyeOffIcon, LockIcon } from './icons';
import { formatKes } from '../lib/social';

type Variant = 'feed' | 'card' | 'detail' | 'thumb' | 'circle';

const STYLES: Record<
  Variant,
  { img: string; video: string; rounded: string; placeholder: string }
> = {
  feed: {
    img: 'photo max-h-[70vh] w-full',
    video: 'max-h-[70vh] w-full bg-black object-contain',
    rounded: '',
    placeholder: 'min-h-48',
  },
  card: {
    img: 'photo max-h-52 w-full',
    video: 'max-h-52 w-full bg-black object-contain',
    rounded: '',
    placeholder: 'min-h-40',
  },
  detail: {
    img: 'photo max-h-[75vh] w-full rounded-2xl',
    video: 'max-h-[75vh] w-full rounded-2xl bg-black object-contain',
    rounded: 'rounded-2xl',
    placeholder: 'min-h-[320px]',
  },
  thumb: {
    img: 'photo h-36 w-full',
    video: 'h-36 w-full bg-black object-contain',
    rounded: '',
    placeholder: 'min-h-36',
  },
  circle: {
    img: 'max-h-72 w-full object-cover',
    video: 'max-h-72 w-full bg-black',
    rounded: '',
    placeholder: 'min-h-52',
  },
};

interface PostMediaProps {
  post: Post;
  variant?: Variant;
  /** The creator's own view never blurs their own sensitive post. */
  ownerView?: boolean;
  /** Detail page only: opens the M-PESA unlock sheet. */
  onUnlock?: () => void;
}

/**
 * One place for every media state a post can be in:
 *
 *   • normal          — the real image/video;
 *   • locked (paid)   — the blurred teaser + lock scrim, never the original;
 *   • sensitive       — the real media blurred until the viewer taps View;
 *   • locked + sensitive — the lock wins, because there is nothing to reveal
 *                         until the post is paid for.
 *
 * The teaser (`previewUrl`) is generated at upload time and is irreversible,
 * so a non-buyer seeing it cannot recover the original.
 */
export default function PostMedia({
  post,
  variant = 'feed',
  ownerView = false,
  onUnlock,
}: PostMediaProps) {
  const [revealed, setRevealed] = useState(false);
  const styles = STYLES[variant];
  const hideable = post.type === 'image' || post.type === 'video';
  const locked = post.price > 0 && !post.owned;

  if (!hideable) return null;

  const preview = post.previewUrl ? mediaSrc(post.previewUrl) : null;
  const media = post.mediaUrl ? mediaSrc(post.mediaUrl) : null;
  const sensitive = Boolean(post.isSensitive) && !ownerView;
  const blurred = sensitive && !revealed;

  if (!media && !preview && !locked) return null;

  // ── Paid + locked ─────────────────────────────────────────────────────────
  if (locked) {
    return (
      <div className={`relative isolate overflow-hidden ${styles.rounded}`}>
        {preview ? (
          <img
            src={preview}
            alt=""
            aria-hidden="true"
            className={`${styles.img} scale-105 blur-[2px]`}
          />
        ) : (
          <div
            aria-hidden="true"
            className={`${styles.img} ${styles.placeholder} bg-[radial-gradient(circle_at_18%_22%,rgba(255,255,255,0.16),transparent_46%),radial-gradient(circle_at_82%_65%,rgba(255,255,255,0.09),transparent_42%)] bg-surface-3`}
          />
        )}
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/45 px-4 py-6 text-center backdrop-blur-[1px]">
          <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/40 text-ink">
            <LockIcon className="h-5 w-5" />
          </span>
          <p className="text-sm font-semibold text-ink">Locked content</p>
          <p className="max-w-xs text-xs leading-relaxed text-white/75">
            {post.price > 0 ? `Unlock for ${formatKes(post.price)} to see it clearly.` : ''}
          </p>
          {onUnlock && variant === 'detail' && (
            <button
              type="button"
              className="btn btn-primary mt-1 px-4 py-2 text-xs"
              onClick={(event) => {
                event.stopPropagation();
                onUnlock();
              }}
            >
              Unlock for {formatKes(post.price)}
            </button>
          )}
        </div>
      </div>
    );
  }

  // ── Sensitive, not locked, not revealed ───────────────────────────────────
  if (blurred) {
    return (
      <div className={`relative isolate overflow-hidden ${styles.rounded}`}>
        {preview ? (
          <img
            src={preview}
            alt=""
            aria-hidden="true"
            className={`${styles.img} scale-105 blur-sm`}
          />
        ) : media && post.type === 'image' ? (
          <img
            src={media}
            alt=""
            aria-hidden="true"
            className={`${styles.img} scale-110 blur-2xl`}
          />
        ) : media && post.type === 'video' ? (
          <video
            src={media}
            muted
            playsInline
            preload="metadata"
            aria-hidden="true"
            className={`${styles.video} scale-110 blur-2xl`}
          />
        ) : (
          <div
            aria-hidden="true"
            className={`${styles.img} ${styles.placeholder} bg-[radial-gradient(circle_at_25%_20%,rgba(255,255,255,0.14),transparent_45%),radial-gradient(circle_at_75%_70%,rgba(255,255,255,0.08),transparent_42%)] bg-surface-3`}
          />
        )}
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/40 px-4 py-6 text-center">
          <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/40 text-ink">
            <EyeOffIcon className="h-5 w-5" />
          </span>
          <p className="text-sm font-semibold text-ink">Sensitive content</p>
          <p className="max-w-xs text-xs leading-relaxed text-white/75">
            This post is blurred until you choose to view it.
          </p>
          <button
            type="button"
            className="btn btn-ghost mt-1 border-white/25 bg-black/30 px-4 py-2 text-xs text-ink hover:bg-black/50"
            onClick={(event) => {
              event.stopPropagation();
              setRevealed(true);
            }}
          >
            View content
          </button>
        </div>
      </div>
    );
  }

  // ── Normal / revealed ─────────────────────────────────────────────────────
  if (!media) return null;
  if (post.type === 'image') {
    return (
      <MediaImg
        src={media}
        alt={post.caption || 'Post image'}
        className={styles.img}
      />
    );
  }
  return (
    <video
      src={media}
      controls={variant === 'detail' || variant === 'feed' || variant === 'circle'}
      playsInline
      muted={variant === 'card' || variant === 'thumb'}
      preload="metadata"
      onClick={(event) => event.stopPropagation()}
      className={styles.video}
    />
  );
}
