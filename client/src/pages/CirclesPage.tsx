/**
 * Circles — private friend groups.
 *
 * A circle has its own feed and its own live rooms; both are invisible to
 * everyone outside the member list. This page is the front door: create one,
 * redeem an invite, or jump back into one you already belong to.
 */
import { useEffect, useState, type FormEvent } from 'react';
import type { PageProps } from '../shell/pageProps';
import type { Circle } from '../types/social';
import { Link, navigate } from '../lib/router';
import {
  SocialError,
  createCircle,
  joinCircle,
  listCircles,
} from '../lib/social';
import { AlertIcon, PlusIcon, SpinnerIcon, UsersIcon } from '../components/icons';
import HeroBanner from '../components/HeroBanner';

export default function CirclesPage({ account, config, requireAuth }: PageProps) {
  const [items, setItems] = useState<Circle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'create' | 'join' | null>(null);

  const enabled = config.commerce.enabled && config.commerce.circles;

  useEffect(() => {
    if (!account) {
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    listCircles()
      .then((data) => {
        if (live) setItems(data.items);
      })
      .catch((err) => {
        if (live) setError(err instanceof SocialError ? err.message : 'Could not load your circles.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [account]);

  async function submitCreate(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth('Sign in to create a circle.')) return;
    setBusy('create');
    setError(null);
    try {
      const { circle } = await createCircle({ name, description });
      setItems((prev) => [{ ...circle, myRole: 'owner' }, ...prev]);
      setName('');
      setDescription('');
      navigate(`/circle/${circle.id}`);
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'The circle could not be created.');
    } finally {
      setBusy(null);
    }
  }

  async function submitJoin(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth('Sign in to join a circle.')) return;
    setBusy('join');
    setError(null);
    try {
      const { circle } = await joinCircle(code.trim());
      setItems((prev) => (prev.some((c) => c.id === circle.id) ? prev : [circle, ...prev]));
      setCode('');
      navigate(`/circle/${circle.id}`);
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'That invite could not be used.');
    } finally {
      setBusy(null);
    }
  }

  if (!account) {
    return (
      <div className="mx-auto max-w-md space-y-4">
        <HeroBanner
          img="/img/hero-live.webp"
          eyebrow="Friends only"
          title="Your circle, your people"
          text="Create a private group with its own feed and live rooms. Invite only — nobody else can see it."
        />
        <div className="card p-6">
          <button
            type="button"
            className="btn btn-primary w-full"
            onClick={() => requireAuth('Sign in to create a circle.')}
          >
            Sign in to use circles
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <HeroBanner
        img="/img/hero-live.webp"
        eyebrow="Friends only"
        title="Circles"
        text="Private groups with their own feed and live rooms. Add friends by username or share an invite code."
      />

      {!enabled && (
        <p className="rounded-xl border border-warn/30 bg-warn/10 px-4 py-3 text-sm text-warn">
          Circles are switched off right now. An owner can turn them back on in Settings.
        </p>
      )}

      {error && (
        <p className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-xs leading-relaxed text-danger">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <form onSubmit={(event) => void submitCreate(event)} className="card space-y-3 p-5">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <PlusIcon className="h-4 w-4" /> Create a circle
          </p>
          <div>
            <label className="label" htmlFor="circle-name">
              Name
            </label>
            <input
              id="circle-name"
              className="field"
              maxLength={60}
              placeholder="e.g. The 6am crew"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={!enabled || busy !== null}
            />
          </div>
          <div>
            <label className="label" htmlFor="circle-description">
              What is it for? (optional)
            </label>
            <input
              id="circle-description"
              className="field"
              maxLength={200}
              placeholder="Weekend plans, clips, lives…"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={!enabled || busy !== null}
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary w-full"
            disabled={!enabled || busy !== null || !name.trim()}
          >
            {busy === 'create' && <SpinnerIcon className="h-4 w-4" />}
            Create circle
          </button>
        </form>

        <form onSubmit={(event) => void submitJoin(event)} className="card space-y-3 p-5">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <UsersIcon className="h-4 w-4" /> Join with an invite
          </p>
          <div>
            <label className="label" htmlFor="circle-code">
              Invite code
            </label>
            <input
              id="circle-code"
              className="field"
              placeholder="c1a2b3c4d5"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              disabled={!enabled || busy !== null}
            />
          </div>
          <p className="text-xs leading-relaxed text-muted">
            The owner can also add you directly from the circle page — just give them your
            username.
          </p>
          <button
            type="submit"
            className="btn btn-ghost w-full"
            disabled={!enabled || busy !== null || !code.trim()}
          >
            {busy === 'join' && <SpinnerIcon className="h-4 w-4" />}
            Join circle
          </button>
        </form>
      </div>

      <div className="space-y-3">
        <p className="label">Your circles</p>
        {loading ? (
          <p className="card flex items-center gap-2 p-5 text-sm text-muted">
            <SpinnerIcon className="h-4 w-4" /> Loading…
          </p>
        ) : items.length === 0 ? (
          <p className="card p-5 text-sm text-muted">
            No circles yet. Create one above, or redeem an invite from a friend.
          </p>
        ) : (
          items.map((circle) => (
            <Link
              key={circle.id}
              to={`/circle/${circle.id}`}
              className="card flex items-center gap-3 p-4 transition hover:border-accent/40"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-accent/15 text-accent">
                <UsersIcon className="h-5 w-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-ink">{circle.name}</span>
                <span className="block truncate text-xs text-muted">
                  {circle.members} member{circle.members === 1 ? '' : 's'} · owner @{circle.ownerName}
                </span>
              </span>
              <span className="rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
                {circle.myRole === 'owner' ? 'Owner' : 'Member'}
              </span>
            </Link>
          ))
        )}
      </div>
    </div>
  );
}
