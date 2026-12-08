/**
 * CreatePost — the earning screen: pick a type, attach media, set a price and
 * see exactly what the platform's cut leaves you before you publish.
 *
 * The order of operations matters for the wallet: the file is uploaded first
 * (one raw-bytes POST, no base64), and only a successful upload is turned into
 * a post — a failed upload never leaves a half-written row behind. Validation
 * runs entirely client-side so a typo costs no network round trip, and the
 * server error strings still come back verbatim if the server disagrees.
 */
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { PageProps } from '../shell/pageProps';
import type { Post } from '../types/social';
import { SocialError, createPost, formatKes, netOf, uploadMedia } from '../lib/social';
import { accessLabel } from '../lib/duration';
import { makeBlurredPreview } from '../lib/preview';
import { Link, navigate } from '../lib/router';
import {
  AlertIcon,
  CamIcon,
  CheckIcon,
  EyeOffIcon,
  LockIcon,
  SpinnerIcon,
} from '../components/icons';
import HeroBanner from '../components/HeroBanner';
import CameraCapture from '../components/CameraCapture';

type Kind = Post['type'];
const MAX_CAPTION = 2000;
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;

/** Access windows up to 24 h — the creator sets them; nobody's paid forever. */
const DURATIONS: { value: number; label: string }[] = [
  { value: 15, label: '15 minutes' },
  { value: 30, label: '30 minutes' },
  { value: 60, label: '1 hour' },
  { value: 180, label: '3 hours' },
  { value: 360, label: '6 hours' },
  { value: 720, label: '12 hours' },
  { value: 1440, label: '24 hours' },
];

const KINDS: { key: Kind; label: string }[] = [
  { key: 'image', label: 'Image' },
  { key: 'video', label: 'Video' },
  { key: 'link', label: 'Link' },
  { key: 'text', label: 'Text' },
];

export default function CreatePostPage({
  account,
  config,
  requireAuth,
  adultOk,
  acknowledgeAdult,
}: PageProps) {
  const [type, setType] = useState<Kind>('image');
  const [caption, setCaption] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [priceRaw, setPriceRaw] = useState('0');
  const [accessMinutes, setAccessMinutes] = useState<number>(60);
  const [preset, setPreset] = useState<string>('60');
  const [customAccess, setCustomAccess] = useState('');
  const [isAdult, setIsAdult] = useState(false);
  const [isSensitive, setIsSensitive] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  /** When set, the post goes to a private friend circle and is free. */
  const [circleId, setCircleId] = useState<number | null>(null);
  const [stage, setStage] = useState<'upload' | 'publish' | 'done' | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  // Object URLs are browser memory the state alone cannot free — track the
  // live one in a ref so unmount can revoke it even after several swaps.
  const previewRef = useRef<string | null>(null);
  const timerRef = useRef<number | null>(null);

  function swapPreview(next: string | null) {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = next;
    setPreview(next);
  }

  useEffect(
    () => () => {
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    },
    [],
  );

  // `/create?circle=12` — the circle page links here with its id.
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('circle');
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) setCircleId(parsed);
  }, []);

  const commerce = config.commerce;
  const price = circleId ? 0 : Math.max(0, Math.round(Number(priceRaw) || 0));
  const { commission, net } = netOf(price, commerce.commissionRate);
  const canAck = Boolean(
    commerce.adult && account && Number(account.profile?.age) >= 18 && !adultOk,
  );

  function pickFile(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0] ?? null;
    setFile(chosen);
    setFieldError(null);
    swapPreview(chosen ? URL.createObjectURL(chosen) : null);
  }

  /** A still or clip from the in-app camera behaves exactly like a picked file. */
  function acceptCapture(captured: File, capturedKind: 'image' | 'video') {
    if (capturedKind !== type) setType(capturedKind);
    setFile(captured);
    setFieldError(null);
    swapPreview(URL.createObjectURL(captured));
  }

  /** Every rule the server would also enforce, checked before any upload. */
  function validate(): string | null {
    if (!caption.trim()) return 'Write a caption before publishing.';
    if (caption.length > MAX_CAPTION) return `Caption is over ${MAX_CAPTION} characters.`;
    if ((type === 'image' || type === 'video') && !file) {
      return type === 'image' ? 'Choose a photo to upload.' : 'Choose a video to upload.';
    }
    if (file && file.size > MAX_MEDIA_BYTES) {
      return 'Media must be 32 MB or smaller.';
    }
    if (type === 'link' && !/^https?:\/\/\S+$/i.test(linkUrl.trim())) {
      return 'The link must start with http:// or https://';
    }
    if (!Number.isFinite(Number(priceRaw)) || Number(priceRaw) < 0) {
      return 'Price must be zero or more.';
    }
    if (price > 0 && (price < commerce.minPrice || price > commerce.maxPrice)) {
      return `A paid post must cost between ${formatKes(commerce.minPrice)} and ${formatKes(
        commerce.maxPrice,
      )} — or 0 to publish it free.`;
    }
    if (price > 0 && (!Number.isFinite(accessMinutes) || accessMinutes < 1 || accessMinutes > 1440)) {
      return 'Access must be between 1 and 1440 minutes (1 hour to 24 hours).';
    }
    if (isAdult && !commerce.adult) return 'Adult posts are not allowed on this platform.';
    if (isAdult && !adultOk) return 'Confirm you are 18 or over before posting adult content.';
    return null;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (stage === 'upload' || stage === 'publish') return;
    setServerError(null);

    const problem = validate();
    setFieldError(problem);
    if (problem) return;
    if (!requireAuth('Sign in to start earning.')) return;

    try {
      let mediaKey: string | undefined;
      let previewKey: string | undefined;
      if (file) {
        setStage('upload');
        const uploaded = await uploadMedia(file, { directUpload: config.media.directUpload });
        mediaKey = uploaded.key;

        // Locked and sensitive posts both need the irreversible teaser. Free,
        // ordinary posts skip the extra upload entirely.
        if (price > 0 || isSensitive) {
          const teaser = await makeBlurredPreview(file);
          if (teaser) {
            const uploadedPreview = await uploadMedia(teaser, {
              directUpload: config.media.directUpload,
            });
            previewKey = uploadedPreview.key;
          }
        }
      }
      setStage('publish');
      const { post } = await createPost({
        caption: caption.trim(),
        price,
        isAdult,
        isSensitive,
        type,
        ...(mediaKey ? { mediaKey } : {}),
        ...(previewKey ? { previewKey } : {}),
        ...(type === 'link' ? { linkUrl: linkUrl.trim() } : {}),
        ...(price > 0 ? { accessMinutes } : {}),
        ...(circleId ? { circleId } : {}),
      });
      setStage('done');
      // A beat of "Published" so the button press does not feel swallowed.
      timerRef.current = window.setTimeout(() => navigate(`/post/${post.id}`), 900);
    } catch (err) {
      setServerError(
        err instanceof SocialError ? err.message : 'The post could not be published.',
      );
      setStage(null);
    }
  }

  // ── Signed out ────────────────────────────────────────────────────────────
  if (!account) {
    return (
      <div className="mx-auto max-w-md space-y-4">
        {/* The banner carries the pitch (and the page's h1); the card below is
            left with the single action it exists for. */}
        <HeroBanner
          img="/img/hero-create.webp"
          eyebrow="Create & earn"
          title="Start earning on Matchup"
          text="Sign in to publish posts, set prices in KES and get paid to your M-PESA wallet."
        />
        <div className="card p-6">
          <button
            type="button"
            className="btn btn-primary w-full"
            onClick={() => requireAuth('Sign in to start earning.')}
          >
            Sign in to post
          </button>
        </div>
        <div className="card space-y-3 p-5 text-sm">
          <p className="label">What an account gives you</p>
          <p className="leading-relaxed text-muted">
            <span className="font-semibold text-ink">Post &amp; earn</span> — sell photos, clips,
            links or text from {formatKes(commerce.minPrice)} up to {formatKes(commerce.maxPrice)}.
          </p>
          <p className="leading-relaxed text-muted">
            <span className="font-semibold text-ink">Wallet</span> — every sale lands in your
            balance and withdraws to your M-PESA number.
          </p>
          <p className="leading-relaxed text-muted">
            <span className="font-semibold text-ink">Group calls</span> — host live rooms and
            conferences alongside the 1v1 chat.
          </p>
        </div>
      </div>
    );
  }

  // ── Published ─────────────────────────────────────────────────────────────
  if (stage === 'done') {
    return (
      <div className="mx-auto max-w-md card p-8 text-center">
        <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-ok/15 text-ok">
          <CheckIcon className="h-6 w-6" />
        </span>
        <p className="mt-3 text-base font-bold text-ink">Your post is live</p>
        <p className="mt-1 text-sm text-muted">Opening it now…</p>
      </div>
    );
  }

  const busy = stage === 'upload' || stage === 'publish';
  const needsMedia = type === 'image' || type === 'video';

  return (
    <form onSubmit={(event) => void submit(event)} className="mx-auto max-w-2xl space-y-4">
      <HeroBanner
        img="/img/hero-create.webp"
        eyebrow="Create & earn"
        title="Create a post"
        text={`Free or paid — you keep ${100 - commerce.commissionRate}% of every sale.`}
      />

      {/* ── Type ────────────────────────────────────────────────────────── */}
      <div>
        <p className="label">Type</p>
        <div className="flex flex-wrap gap-2">
          {KINDS.map((kind) => (
            <button
              key={kind.key}
              type="button"
              aria-pressed={type === kind.key}
              disabled={busy}
              className={`btn px-4 py-2 text-xs ${type === kind.key ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => {
                // Re-selecting the current type must not throw away the file
                // the user already picked.
                if (kind.key === type) return;
                setType(kind.key);
                setFieldError(null);
                setFile(null);
                swapPreview(null);
              }}
            >
              {kind.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── Media / link ────────────────────────────────────────────────── */}
      {needsMedia && (
        <div>
          <label className="label" htmlFor="post-file">
            {type === 'image' ? 'Photo' : 'Video'}
          </label>
          <input
            id="post-file"
            type="file"
            accept={type === 'image' ? 'image/*' : 'video/*'}
            disabled={busy}
            onChange={pickFile}
            className="block w-full text-xs text-muted file:mr-3 file:cursor-pointer file:rounded-xl file:border-0 file:bg-white/10 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-ink hover:file:bg-white/15"
          />
          <button
            type="button"
            className="btn btn-ghost mt-2 px-3 py-2 text-xs"
            disabled={busy}
            onClick={() => setCameraOpen(true)}
          >
            <CamIcon className="h-4 w-4" /> Use camera
          </button>
          <p className="mt-1.5 text-xs leading-relaxed text-muted">
            Upload from your device, or shoot right here — the camera is enhanced for a cleaner
            studio look, and phones can switch between front and rear lenses.
          </p>
          {file && (
            <p className="mt-1.5 truncate text-xs text-muted">
              {file.name} · {(file.size / (1024 * 1024)).toFixed(1)} MB
            </p>
          )}
          {preview && (
            <div className="mt-3 overflow-hidden rounded-xl border border-white/10">
              {type === 'image' ? (
                <img src={preview} alt="Preview" className="photo max-h-64 w-full" />
              ) : (
                <video src={preview} controls playsInline className="max-h-64 w-full bg-black" />
              )}
            </div>
          )}
        </div>
      )}

      {type === 'link' && (
        <div>
          <label className="label" htmlFor="post-link">
            Link
          </label>
          <input
            id="post-link"
            className="field"
            type="url"
            inputMode="url"
            placeholder="https://example.com/video"
            disabled={busy}
            value={linkUrl}
            onChange={(event) => {
              setLinkUrl(event.target.value);
              setFieldError(null);
            }}
          />
          <p className="mt-1.5 text-xs text-muted">Opens in a new tab for everyone who sees it.</p>
        </div>
      )}

      {/* ── Caption ─────────────────────────────────────────────────────── */}
      <div>
        <div className="flex items-baseline justify-between">
          <label className="label" htmlFor="post-caption">
            Caption
          </label>
          <span
            className={`text-[11px] tabular-nums ${
              caption.length > MAX_CAPTION ? 'text-danger' : 'text-muted'
            }`}
          >
            {caption.length}/{MAX_CAPTION}
          </span>
        </div>
        <textarea
          id="post-caption"
          className="field min-h-28 resize-y"
          placeholder={type === 'text' ? 'Say something worth paying for…' : 'What is this post about?'}
          disabled={busy}
          value={caption}
          onChange={(event) => {
            setCaption(event.target.value);
            setFieldError(null);
          }}
        />
      </div>

      {/* ── Price + fee preview ─────────────────────────────────────────── */}
      {circleId ? (
        <p className="rounded-xl border border-ok/30 bg-ok/10 px-4 py-3 text-xs leading-relaxed text-ok">
          This post goes to your circle and is free for its members — circle posts are never
          paywalled.
        </p>
      ) : (
      <div>
        <label className="label" htmlFor="post-price">
          Price (KES)
        </label>
        <input
          id="post-price"
          className="field"
          type="number"
          inputMode="numeric"
          min={0}
          max={commerce.maxPrice}
          step={1}
          disabled={busy}
          value={priceRaw}
          onChange={(event) => {
            setPriceRaw(event.target.value);
            setFieldError(null);
          }}
        />
        <p className="mt-1.5 text-xs text-muted">
          0 = free · accepted range {formatKes(commerce.minPrice)}–{formatKes(commerce.maxPrice)}{' '}
          per view.
        </p>

        <div className="mt-3 rounded-xl border border-white/10 bg-surface-3/60 px-4 py-3 text-sm">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-muted">Price</span>
            <span className="font-semibold tabular-nums text-ink">{formatKes(price)}</span>
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-3">
            <span className="text-muted">Platform fee ({commerce.commissionRate}%)</span>
            <span className="tabular-nums text-warn">− {formatKes(commission)}</span>
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-3 border-t border-white/10 pt-2">
            <span className="font-semibold text-ink">You receive</span>
            <span className="font-bold tabular-nums text-ok">{formatKes(net)}</span>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            The fee is charged only when someone actually pays — a post nobody buys costs nothing.
          </p>
        </div>
      </div>
      )}

      {/* ── Access window (paid content) ───────────────────────────────── */}
      {price > 0 && (
        <div>
          <label className="label" htmlFor="access-minutes">
            Access window
          </label>
          <select
            id="access-minutes"
            className="field"
            disabled={busy}
            value={preset}
            onChange={(event) => {
              setPreset(event.target.value);
              setFieldError(null);
              if (event.target.value !== 'custom') {
                setAccessMinutes(Number(event.target.value) || 60);
                setCustomAccess('');
              }
            }}
          >
            {DURATIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
            <option value="custom">Custom…</option>
          </select>
          {preset === 'custom' && (
            <input
              className="field mt-2"
              type="number"
              min={1}
              max={1440}
              inputMode="numeric"
              placeholder="Minutes, 1–1440 (e.g. 90)"
              aria-label="Custom access, in minutes"
              value={customAccess}
              onChange={(event) => {
                setCustomAccess(event.target.value);
                setFieldError(null);
                setAccessMinutes(Math.trunc(Number(event.target.value) || 60));
              }}
            />
          )}
          <p className="mt-1.5 text-xs leading-relaxed text-muted">
            Buyers keep access only for this window — no forever purchases.{' '}
            <span className="font-semibold text-ink">Selected: {accessLabel(accessMinutes)}.</span>
          </p>
        </div>
      )}

      {/* ── 18+ ─────────────────────────────────────────────────────────── */}
      {commerce.adult ? (
        canAck ? (
          <div className="rounded-xl border border-warn/30 bg-warn/10 p-3.5">
            <p className="text-xs leading-relaxed text-warn">
              Adult posts exist on this platform — confirm you are 18 or over before you can flag
              a post as 18+.
            </p>
            <button
              type="button"
              className="btn btn-ghost mt-2.5 px-3 py-1.5 text-xs"
              onClick={acknowledgeAdult}
            >
              I&apos;m 18 or over — show adult posts
            </button>
          </div>
        ) : (
          <label className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-surface-3/60 px-4 py-3">
            <span>
              <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
                <LockIcon className="h-4 w-4" /> Mark as 18+
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted">
                Only viewers who passed the adult check will see this post.
              </span>
            </span>
            <input
              type="checkbox"
              className="h-5 w-5 shrink-0 accent-accent"
              disabled={!adultOk}
              checked={isAdult}
              onChange={(event) => setIsAdult(event.target.checked)}
            />
          </label>
        )
      ) : null}

      {/* ── Sensitive media ─────────────────────────────────────────────── */}
      {needsMedia && (
        <label className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-surface-3/60 px-4 py-3">
          <span>
            <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
              <EyeOffIcon className="h-4 w-4" /> Mark as sensitive
            </span>
            <span className="mt-0.5 block text-xs leading-relaxed text-muted">
              Feeds show a blurred preview with a “Sensitive content” notice until someone taps
              View. This works on free posts too — it is separate from the price lock.
            </span>
          </span>
          <input
            type="checkbox"
            className="h-5 w-5 shrink-0 accent-accent"
            disabled={busy}
            checked={isSensitive}
            onChange={(event) => setIsSensitive(event.target.checked)}
          />
        </label>
      )}

      {/* ── Errors ──────────────────────────────────────────────────────── */}
      {fieldError && (
        <p className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-xs leading-relaxed text-danger">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" />
          {fieldError}
        </p>
      )}
      {serverError && (
        <p className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-xs leading-relaxed text-danger">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" />
          {serverError}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {stage === 'upload' && <SpinnerIcon className="h-4 w-4" />}
          {stage === 'publish' && <SpinnerIcon className="h-4 w-4" />}
          {stage === 'upload'
            ? 'Uploading media…'
            : stage === 'publish'
              ? 'Publishing…'
              : price > 0
                ? `Publish for ${formatKes(price)}`
                : 'Publish'}
        </button>
        <Link to="/" className="btn btn-ghost">
          Cancel
        </Link>
      </div>

      <CameraCapture
        open={cameraOpen}
        kind={type === 'video' ? 'video' : 'image'}
        onClose={() => setCameraOpen(false)}
        onCapture={acceptCapture}
      />
    </form>
  );
}
