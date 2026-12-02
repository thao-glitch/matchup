/**
 * One friend circle: members, a private feed, and live rooms.
 *
 * Everything here is gated server-side by membership — the page is just the
 * surface. The owner can add/remove friends and copy the invite code; members
 * can post, go live, or leave.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { PageProps } from '../shell/pageProps';
import type { CircleDetail, Post, Room } from '../types/social';
import { Link, navigate } from '../lib/router';
import {
  SocialError,
  addCircleMember,
  listCirclePosts,
  listCircleRooms,
  getCircle,
  removeCircleMember,
  timeAgo,
} from '../lib/social';
import { createRoom } from '../lib/rooms';
import { mediaSrc } from '../lib/mediaUrl';
import Avatar from '../components/Avatar';
import MediaImg from '../components/MediaImg';
import { AlertIcon, ArrowLeftIcon, CheckIcon, PlusIcon, SpinnerIcon, UsersIcon, VideoIcon } from '../components/icons';

export default function CirclePage({ account, config, params, requireAuth }: PageProps) {
  const id = Number(params.id);
  const [detail, setDetail] = useState<CircleDetail | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [memberName, setMemberName] = useState('');
  const [adding, setAdding] = useState(false);
  const [liveTitle, setLiveTitle] = useState('');
  const [liveMax, setLiveMax] = useState(6);
  const [starting, setStarting] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    if (!account || !Number.isInteger(id) || id <= 0) return;
    setLoading(true);
    setError(null);
    try {
      const data = await getCircle(id);
      setDetail(data);
      const [feed, live] = await Promise.all([
        listCirclePosts(id, { size: 30, adult: config.commerce.adult }),
        listCircleRooms(id).catch(() => ({ items: [] as Room[] })),
      ]);
      setPosts(feed.items);
      setRooms(live.items);
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'That circle could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [account, id, config.commerce.adult]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!detail) return;
    const timer = window.setInterval(() => {
      listCircleRooms(id)
        .then((data) => setRooms(data.items))
        .catch(() => undefined);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [detail, id]);

  async function addMember(event: FormEvent) {
    event.preventDefault();
    setAdding(true);
    setError(null);
    setNotice(null);
    try {
      const data = await addCircleMember(id, memberName.trim());
      setDetail((prev) => (prev ? { ...prev, members: data.members, circle: data.circle } : prev));
      setMemberName('');
      setNotice('Friend added.');
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'That friend could not be added.');
    } finally {
      setAdding(false);
    }
  }

  async function removeMember(accountId: number, username: string) {
    setError(null);
    try {
      const data = await removeCircleMember(id, accountId);
      setDetail((prev) => (prev ? { ...prev, members: data.members, circle: data.circle } : prev));
      setNotice(`${username} removed.`);
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'That member could not be removed.');
    }
  }

  async function leave() {
    if (!account) return;
    if (!window.confirm('Leave this circle? You can rejoin with the invite code.')) return;
    try {
      await removeCircleMember(id, Number(account.id));
      navigate('/circles');
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'You could not leave the circle.');
    }
  }

  async function goLive(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth('Sign in to go live.')) return;
    setStarting(true);
    setError(null);
    try {
      const room = await createRoom({
        title: liveTitle.trim() || `${detail?.circle.name ?? 'Circle'} live`,
        price: 0,
        isAdult: false,
        max: Math.min(12, Math.max(2, liveMax)),
        kind: 'group',
        circleId: id,
      });
      navigate(`/room/${room.slug}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The live room could not be started.');
    } finally {
      setStarting(false);
    }
  }

  async function copyInvite() {
    if (!detail) return;
    try {
      await navigator.clipboard.writeText(detail.circle.inviteCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Copy failed — select the code and copy it manually.');
    }
  }

  if (!account) {
    return (
      <div className="mx-auto max-w-md card p-6 text-center">
        <p className="text-sm text-muted">Sign in to open your circles.</p>
        <button
          type="button"
          className="btn btn-primary mt-3"
          onClick={() => requireAuth('Sign in to open your circles.')}
        >
          Sign in
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <p className="mx-auto flex max-w-3xl items-center gap-2 card p-6 text-sm text-muted">
        <SpinnerIcon className="h-4 w-4" /> Loading circle…
      </p>
    );
  }

  if (error && !detail) {
    return (
      <div className="mx-auto max-w-md space-y-3">
        <Link to="/circles" className="btn btn-ghost w-fit px-3 py-1.5 text-xs">
          <ArrowLeftIcon className="h-4 w-4" /> Circles
        </Link>
        <p className="card flex items-start gap-2 p-5 text-sm text-danger">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </p>
      </div>
    );
  }

  if (!detail) return null;
  const { circle, members, viewer } = detail;
  const isOwner = viewer.isOwner;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link to="/circles" className="btn btn-ghost px-3 py-1.5 text-xs">
          <ArrowLeftIcon className="h-4 w-4" /> Circles
        </Link>
        <span className="flex-1" />
        {!isOwner && (
          <button type="button" className="btn btn-ghost px-3 py-1.5 text-xs" onClick={() => void leave()}>
            Leave circle
          </button>
        )}
      </div>

      <section className="card space-y-3 p-5">
        <div className="flex items-start gap-3">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-accent/15 text-accent">
            <UsersIcon className="h-6 w-6" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-xl font-bold text-ink">{circle.name}</h1>
            <p className="text-xs text-muted">
              {circle.members} member{circle.members === 1 ? '' : 's'} · owner @{circle.ownerName}
            </p>
            {circle.description && (
              <p className="mt-1 text-sm leading-relaxed text-muted">{circle.description}</p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-surface-3/60 px-3 py-2">
          <span className="text-xs text-muted">Invite code</span>
          <code className="rounded-lg bg-black/30 px-2 py-1 text-xs font-semibold text-ink">
            {circle.inviteCode}
          </code>
          <button type="button" className="btn btn-ghost px-2.5 py-1 text-[11px]" onClick={() => void copyInvite()}>
            {copied ? <CheckIcon className="h-3.5 w-3.5" /> : null} {copied ? 'Copied' : 'Copy'}
          </button>
          <span className="flex-1" />
          <Link to={`/create?circle=${circle.id}`} className="btn btn-primary px-3 py-1.5 text-xs">
            <PlusIcon className="h-3.5 w-3.5" /> Post
          </Link>
        </div>
      </section>

      {error && (
        <p className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-xs leading-relaxed text-danger">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </p>
      )}
      {notice && (
        <p className="flex items-start gap-2 rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-2.5 text-xs leading-relaxed text-ok">
          <CheckIcon className="mt-0.5 h-4 w-4 shrink-0" /> {notice}
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="label">Circle feed</p>
            <button
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-xs"
              onClick={() => void load()}
            >
              Refresh
            </button>
          </div>

          {posts.length === 0 ? (
            <div className="card p-6 text-center text-sm text-muted">
              Nothing here yet. Post a photo, clip or note for the group.
            </div>
          ) : (
            posts.map((post) => (
              <Link
                key={post.id}
                to={`/post/${post.id}`}
                className="card block overflow-hidden transition hover:border-accent/40"
              >
                <div className="flex items-center gap-2 px-4 pt-3">
                  <Avatar username={post.creatorName} src={post.creatorAvatarUrl} className="h-7 w-7" letterClass="text-xs" />
                  <span className="text-xs font-semibold text-ink">@{post.creatorName}</span>
                  <span className="text-[11px] text-muted">{timeAgo(post.createdAt)}</span>
                </div>
                <p className="line-clamp-3 px-4 py-2 text-sm leading-relaxed text-ink">{post.caption}</p>
                {post.mediaUrl && post.type === 'image' && (
                  <MediaImg src={mediaSrc(post.mediaUrl)} alt="" className="max-h-72 w-full object-cover" />
                )}
                {post.mediaUrl && post.type === 'video' && (
                  <video
                    src={mediaSrc(post.mediaUrl)}
                    controls
                    playsInline
                    preload="metadata"
                    className="max-h-72 w-full bg-black"
                  />
                )}
                <div className="flex items-center gap-3 px-4 py-2.5 text-[11px] text-muted">
                  <span>{post.likes} likes</span>
                  <span>{post.comments} comments</span>
                  <span className="ml-auto rounded-full bg-ok/15 px-2 py-0.5 font-semibold text-ok">Members</span>
                </div>
              </Link>
            ))
          )}
        </div>

        <div className="space-y-3">
          <form onSubmit={(event) => void goLive(event)} className="card space-y-3 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-ink">
              <VideoIcon className="h-4 w-4" /> Go live with the circle
            </p>
            <input
              className="field"
              placeholder={`${circle.name} live`}
              maxLength={80}
              value={liveTitle}
              onChange={(event) => setLiveTitle(event.target.value)}
            />
            <label className="flex items-center justify-between gap-3 text-xs text-muted">
              Max people
              <input
                type="number"
                className="field w-20 py-1.5 text-xs"
                min={2}
                max={12}
                value={liveMax}
                onChange={(event) => setLiveMax(Number(event.target.value) || 6)}
              />
            </label>
            <button type="submit" className="btn btn-primary w-full" disabled={starting}>
              {starting && <SpinnerIcon className="h-4 w-4" />} Start room
            </button>
            {rooms.length > 0 && (
              <div className="space-y-2 border-t border-white/10 pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Live now</p>
                {rooms.map((room) => (
                  <Link
                    key={room.id}
                    to={`/room/${room.slug}`}
                    className="flex items-center gap-2 rounded-lg bg-white/5 px-3 py-2 text-xs text-ink transition hover:bg-white/10"
                  >
                    <span className="h-2 w-2 rounded-full bg-danger" />
                    <span className="min-w-0 flex-1 truncate">{room.title}</span>
                    <span className="text-muted">{room.participants ?? 0}</span>
                  </Link>
                ))}
              </div>
            )}
          </form>

          <div className="card space-y-3 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-ink">
              <UsersIcon className="h-4 w-4" /> Members
            </p>
            {isOwner && (
              <form onSubmit={(event) => void addMember(event)} className="flex gap-2">
                <input
                  className="field flex-1 py-1.5 text-xs"
                  placeholder="username"
                  value={memberName}
                  onChange={(event) => setMemberName(event.target.value)}
                />
                <button type="submit" className="btn btn-ghost px-3 py-1.5 text-xs" disabled={adding}>
                  {adding ? <SpinnerIcon className="h-3.5 w-3.5" /> : 'Add'}
                </button>
              </form>
            )}
            <ul className="space-y-1.5">
              {members.map((member) => (
                <li key={member.accountId} className="flex items-center gap-2 text-xs">
                  <Avatar username={member.username} className="h-6 w-6" letterClass="text-[10px]" />
                  <span className="min-w-0 flex-1 truncate text-ink">@{member.username}</span>
                  {member.role === 'owner' ? (
                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-semibold text-accent">Owner</span>
                  ) : isOwner ? (
                    <button
                      type="button"
                      className="text-[10px] font-semibold text-danger hover:underline"
                      onClick={() => void removeMember(member.accountId, member.username)}
                    >
                      Remove
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
