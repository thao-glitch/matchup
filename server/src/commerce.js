/**
 * Commerce — the business rules behind paid content.
 *
 * One module owns every decision about money so the HTTP routes stay thin:
 *
 *   • a creator sets a price → the split (house commission vs. creator net)
 *     is computed in exactly one place, `split()`;
 *   • a viewer pays → `createCharge()` opens a row, fires the STK push, and
 *     `settle()` credits the creator's wallet exactly once, whoever asks
 *     first (callback or status poll);
 *   • entitlement is never stored on the post — it is derived from a `paid`
 *     charge, so refunds/adjustments can never strand a viewer.
 *
 * The18+ rule is enforced here, server-side: an adult post or room needs
 * `commerce.adult` on AND a signed-in account whose profile age is ≥ 18. The
 * client's "I am 18 or over" switch is a UX gate, never the security gate.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mariaStore = require('./mariaStore');
const socialStore = require('./socialStore');
const mediaToken = require('./mediaToken');
const settings = require('./settings');
const accounts = require('./accounts');
const mpesa = require('./mpesa');
const mediaStore = require('./mediaStore');

const { AuthError } = accounts;

/** `maria` = the platform works, `memory` = social features are off. */
let backend = 'memory';

function init(storeMode) {
  backend = storeMode === 'maria' ? 'maria' : 'memory';
}

function requireDb() {
  if (backend !== 'maria') {
    throw new AuthError(
      'storage',
      'The social platform needs the database — MARIADB_* is not configured on this server.',
      503,
    );
  }
}

const cfg = () => settings.get().commerce;

/**
 * The house, as a payee. Premium is the only charge nobody on the platform
 * earns — the money goes to the owner's collection account — but the schema
 * wants a payee on every row, so it is one stable, never-used account id.
 */
const HOUSE_PAYEE = { id: 0, username: 'matchup' };

/** A `premium_until` that has not run out yet. */
function premiumActive(iso) {
  if (!iso) return false;
  const until = new Date(iso).getTime();
  return Number.isFinite(until) && until > Date.now();
}

/** The house cut: `gross → { commission, net }`, rounded to whole cents. */
function split(amount) {
  const gross = Math.max(0, Math.round(Number(amount) || 0));
  const rate = cfg().commissionRate;
  const commission = Math.round((gross * rate) / 100);
  return { gross, commission, net: gross - commission };
}

function requireUser(user) {
  if (!user || typeof user.id !== 'number') {
    throw new AuthError('unauthorized', 'Please sign in to continue.', 401);
  }
  return user;
}

/** Age gate for18+ content — the server's own check, not the client's. */
function isAdultAllowed(user) {
  if (!cfg().adult) return false;
  return Boolean(user && Number(user.profile?.age) >= 18);
}

function requireEnabled(flag, message) {
  const c = cfg();
  if (!c.enabled || !c[flag]) {
    throw new AuthError(flag === 'social' ? 'social-disabled' : 'groups-disabled', message, 409);
  }
}

/**
 * Every payment on the platform is an STK push — there is no manual path left
 * to fall back to, so an unconfigured Daraja has to stop the charge before a
 * row is written, not after a prompt that will never arrive.
 */
function requireStk() {
  if (mpesa.isConfigured()) return;
  const m = settings.get().mpesa;
  const missing = !m.consumerKey || !m.consumerSecret
    ? 'the consumer key and secret'
    : !m.shortcode
      ? 'the shortcode'
      : !m.passkey
        ? 'the Lipa na M-PESA passkey'
        : 'turning M-PESA on';
  throw new AuthError(
    'mpesa-not-configured',
    `M-PESA cannot take a payment yet — ${missing} is still missing in Settings. ` +
      'Test the connection from the dashboard to see exactly what is outstanding.',
    503,
  );
}

// ── Media uploads ────────────────────────────────────────────────────────────

/** Where paid media lives: NOT statically served — only via the gated route. */
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

const MEDIA_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

/**
 * Store one raw upload. The bytes come from `express.raw()` in `server.js`;
 * this validates the type and files them under a random key. Private object
 * storage is used first when configured; MariaDB (`media_blobs`) and the
 * plain filesystem remain as local/development fallbacks.
 *
 * @returns {Promise<string>} the key to hand to `POST /api/posts`
 */
async function saveUpload({ buffer, contentType }) {
  requireDb();
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = MEDIA_TYPES[mime];
  if (!ext) {
    throw new AuthError('media-type', 'Upload an image (JPEG, PNG, WebP, GIF) or a video (MP4, WebM).', 415);
  }
  if (!buffer || !buffer.length) {
    throw new AuthError('media-empty', 'That file is empty — choose another one.', 400);
  }
  const key = `${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}${ext}`;
  // Object storage first: the database is for metadata, not media bytes.
  if (await mediaStore.save(key, mime, buffer)) return key;
  if (backend === 'maria') {
    await mariaStore.saveMediaBlob(key, mime, buffer);
    return key;
  }
  await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
  await fs.promises.writeFile(path.join(UPLOAD_DIR, key), buffer);
  return key;
}

const safeKey = (key) => /^[A-Za-z0-9._-]{4,80}$/.test(String(key || ''));
const MEDIA_EXTENSIONS = new Set(Object.values(MEDIA_TYPES));

/** Validate a client-generated direct-upload key before issuing a Blob token. */
function isMediaKey(key) {
  const value = String(key || '');
  return safeKey(value) && [...MEDIA_EXTENSIONS].some((ext) => value.endsWith(ext));
}

function mediaContentTypes() {
  return Object.keys(MEDIA_TYPES);
}

/** Blob first, then the historical DB row, then the legacy disk file. */
async function mediaExists(key) {
  if (!safeKey(key)) return false;
  try {
    if (await mediaStore.exists(key)) return true;
  } catch {
    /* object storage unavailable — fall through to the durable fallbacks */
  }
  if (backend === 'maria') {
    const blob = await mariaStore.getMediaBlob(key);
    return Boolean(blob);
  }
  return fs.existsSync(path.join(UPLOAD_DIR, key));
}

// ── Posts ────────────────────────────────────────────────────────────────────

/**
 * Publish a post. The price is clamped to the configured band and forced to
 * whole shillings (Daraja only moves integers, so a `KES 7.50` price would
 * only ever settle as 8 and make the split look broken).
 */
async function createPost(user, input = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('social', 'Posts are switched off right now — check back soon.');

  const c = cfg();
  const type = ['image', 'video', 'link', 'text'].includes(input.type) ? input.type : 'text';
  const caption = String(input.caption ?? '').trim().slice(0, 2000);
  const mediaKey = input.mediaKey ? String(input.mediaKey) : null;
  const previewKey = input.previewKey ? String(input.previewKey) : null;
  const linkUrl = input.linkUrl ? String(input.linkUrl).trim().slice(0, 500) : null;

  if (!caption && type === 'text') {
    throw new AuthError('caption', 'Write something first.', 400);
  }
  if (type === 'image' || type === 'video') {
    if (!mediaKey || !safeKey(mediaKey)) {
      throw new AuthError('media', 'Upload a file first — or pick a link post.', 400);
    }
    if (!(await mediaExists(mediaKey))) {
      throw new AuthError('media', 'That upload did not land — try again.', 400);
    }
    // A preview is optional, but when supplied it must be a real, image-only
    // upload. This keeps the public preview route from ever serving a video
    // or an arbitrary object key.
    if (previewKey) {
      if (
        !safeKey(previewKey) ||
        !/\.(jpe?g|png|webp|gif)$/i.test(previewKey) ||
        !(await mediaExists(previewKey))
      ) {
        throw new AuthError('preview', 'The blurred preview did not land — try again.', 400);
      }
    }
  }
  if (type === 'link') {
    if (!linkUrl || !/^https?:\/\//i.test(linkUrl)) {
      throw new AuthError('link', 'Link posts need a full https:// address.', 400);
    }
  }

  const isAdult = Boolean(input.isAdult);
  // Sensitive content is a creator-selected presentation flag. It is not an
  // age gate (that is `isAdult`), so it does not change who may buy the post.
  const isSensitive = Boolean(input.isSensitive);
  if (isAdult) {
    if (!c.adult) {
      throw new AuthError('adult-disabled', '18+ content is switched off on this platform.', 409);
    }
    if (!isAdultAllowed(user)) {
      throw new AuthError('adult-only', '18+ posts are for accounts aged 18 and over.', 403);
    }
  }

  // Free (0) is allowed; anything else is clamped into the configured band.
  let price = Math.round(Number(input.price) || 0);
  if (price > 0) {
    price = Math.min(c.maxPrice, Math.max(c.minPrice, price));
  }

  // Circle posts are private to the group. They are deliberately free: a
  // friend group is a place to share, not another paywall to manage.
  let circleId = null;
  if (input.circleId != null && input.circleId !== '') {
    circleId = Number(input.circleId);
    if (!Number.isInteger(circleId) || circleId <= 0) {
      throw new AuthError('circle', 'That circle does not exist.', 400);
    }
    if (!c.circles) {
      throw new AuthError('circles-disabled', 'Circles are switched off right now.', 409);
    }
    if (!(await socialStore.isCircleMember(circleId, user.id))) {
      throw new AuthError('not-member', 'Join that circle before posting to it.', 403);
    }
    price = 0;
  }

  // Paid posts are always timed — never forever. The window travels with the
  // post and is stamped onto the buyer's access row at settlement time.
  let accessMinutes = null;
  if (price > 0) {
    const raw = Math.trunc(Number(input.accessMinutes) || 60);
    // 1…1440 minutes (1 minute … 24 hours); the default is 60.
    accessMinutes = Math.min(1440, Math.max(1, raw));
  }

  return socialStore.insertPost({
    accountId: user.id,
    username: user.username,
    type,
    caption,
    mediaKey: type === 'image' || type === 'video' ? mediaKey : null,
    previewKey:
      (type === 'image' || type === 'video') && previewKey ? previewKey : null,
    linkUrl: type === 'link' ? linkUrl : null,
    price,
    currency: c.currency,
    isAdult,
    isSensitive,
    accessMinutes,
    circleId,
  });
}

/** One page of the feed, decorated with the viewer's own liked/owned flags. */
async function feed(user, { page, size, q, adult, creatorId } = {}) {
  requireDb();
  const wantsAdult = adult === true || adult === '1' || adult === 1;
  // The adult shelf only exists for signed-in adults — regardless of the switch.
  const showAdult = wantsAdult && isAdultAllowed(user);
  const result = await socialStore.listPosts({
    page,
    size,
    q,
    adult: showAdult,
    creatorId: creatorId ? Number(creatorId) : null,
    readReplica: true,
  });
  const items = await socialStore.decorateForViewer(
    result.items,
    user?.id ?? null,
    isAdultAllowed(user),
  );
  return { ...result, items };
}

/** The creator's own page: hidden rows included, someone else's never. */
async function mine(user, { page, size } = {}) {
  requireDb();
  requireUser(user);
  const result = await socialStore.listPosts({
    page,
    size,
    creatorId: user.id,
    all: true,
    adult: true,
  });
  const items = await socialStore.decorateForViewer(result.items, user.id, isAdultAllowed(user));
  return { ...result, items };
}

/**
 * A single post as the viewer may see it — counts a view, and never leaks
 * `mediaKey` for content they have not paid for.
 */
async function postDetail(user, id) {
  requireDb();
  const post = await socialStore.getPost(id);
  if (!post || post.status === 'removed') {
    throw new AuthError('not-found', 'That post is no longer here.', 404);
  }
  if (post.circleId) {
    const member = user ? await socialStore.isCircleMember(post.circleId, user.id) : false;
    if (!member) {
      // Do not confirm the post exists to someone outside the circle.
      throw new AuthError('not-found', 'That post is no longer here.', 404);
    }
  }
  if (post.isAdult && !isAdultAllowed(user)) {
    throw new AuthError('adult-only', 'This post is for accounts aged 18 and over.', 403);
  }

  const owned =
    post.price <= 0 ||
    post.creatorId === user?.id ||
    (await socialStore.isEntitled({
      purpose: 'post',
      refId: post.id,
      accountId: user?.id ?? -1,
    }));
  const liked = user
    ? (await socialStore.decorateForViewer([{ ...post, owned }], user.id, isAdultAllowed(user)))[0]
        .liked
    : false;

  // The owner always sees their own numbers go up; a viewer's hit is cheap
  // enough to count too (it is one fire-and-forget UPDATE).
  socialStore.countView(post.id);

  const { mediaKey, ...safe } = post;
  return {
    post: {
      ...safe,
      previewUrl: post.previewKey ? `/api/posts/${post.id}/preview` : null,
      liked,
      owned,
      // Paid media gets the signed claim an <img>/`<video>` tag can carry —
      // see `mediaToken.js`; free media needs no credentials at all.
      mediaUrl:
        owned && post.mediaKey
          ? `/api/posts/${post.id}/media${
              post.price > 0 && user ? `?t=${mediaToken.mint(post.id, user.id, isAdultAllowed(user))}` : ''
            }`
          : null,
    },
  };
}

/**
 * Read one stored file back: object storage first, then the historical
 * `media_blobs` row, then the legacy disk file. Returns `null` when nothing
 * holds the bytes anymore (the caller turns that into a 404).
 *
 * Shared by the post paywall and the public profile-photo route so there is
 * exactly one definition of "where does media live".
 */
async function readMediaBytes(rawKey) {
  const key = path.basename(String(rawKey || ''));
  if (!safeKey(key)) return null;
  const mimeFor = (value) =>
    Object.entries(MEDIA_TYPES).find(([, ext]) => value.endsWith(ext))?.[0] ||
    'application/octet-stream';

  let data = null;
  let type = mimeFor(key);
  try {
    const stored = await mediaStore.read(key);
    if (stored?.data) {
      data = stored.data;
      type = stored.mime || type;
    }
  } catch (err) {
    console.warn('[commerce] blob read failed:', err.message);
  }

  if (!data && backend === 'maria') {
    const blob = await mariaStore.getMediaBlob(key);
    if (blob?.data) {
      data = Buffer.isBuffer(blob.data) ? blob.data : Buffer.from(blob.data);
      type = blob.mime || type;
    }
  }

  if (!data && backend !== 'maria') {
    const file = path.join(UPLOAD_DIR, key);
    if (fs.existsSync(file)) data = await fs.promises.readFile(file);
  }

  return data ? { data, type, key } : null;
}

/** Send bytes back with cache headers and HTTP range support (video seeking). */
function sendMedia(res, data, type, cacheControl = 'private, max-age=60') {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', String(data.length));
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('Accept-Ranges', 'bytes');
  const range = res.req.headers.range;
  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) : data.length - 1;
      if (start < data.length) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${data.length}`);
        res.setHeader('Content-Length', String(end - start + 1));
        return res.end(data.subarray(start, end + 1));
      }
    }
  }
  return res.end(data);
}

// ── Profile photos (avatar / banner) ────────────────────────────────────────

/** Images only — a profile photo is never a video, and never arbitrary bytes. */
const PHOTO_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const PHOTO_MAX_BYTES = 4 * 1024 * 1024; // 4 MB, inside Vercel's body limit

/**
 * Store one account's profile photo under a key that names its owner, so an
 * orphaned file is obvious in a bucket listing and never collides across
 * accounts. Same storage ladder as post media: Blob → `media_blobs` → disk.
 *
 * @returns {Promise<string>} the key to write into `accounts.avatar_key`
 */
async function saveProfilePhoto({ buffer, contentType, kind, accountId }) {
  requireDb();
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = PHOTO_TYPES[mime];
  if (!ext) {
    throw new AuthError('photo-type', 'Upload a JPEG, PNG, WebP or GIF image.', 415);
  }
  if (!buffer || !buffer.length) {
    throw new AuthError('photo-empty', 'That file is empty — choose another one.', 400);
  }
  if (buffer.length > PHOTO_MAX_BYTES) {
    throw new AuthError('photo-too-large', 'Photos must be 4 MB or smaller.', 413);
  }
  const prefix = `${kind === 'banner' ? 'bnn' : 'avt'}${Number(accountId) || 0}-`;
  const key = `${prefix}${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}${ext}`;
  if (await mediaStore.save(key, mime, buffer)) return key;
  if (backend === 'maria') {
    await mariaStore.saveMediaBlob(key, mime, buffer);
    return key;
  }
  await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
  await fs.promises.writeFile(path.join(UPLOAD_DIR, key), buffer);
  return key;
}

/** Remove a photo's bytes from every backend it might have landed in. */
async function deleteProfilePhoto(key) {
  if (!key) return;
  const safe = path.basename(String(key));
  if (!safeKey(safe)) return;
  try {
    await mediaStore.remove(safe);
  } catch (err) {
    console.warn('[commerce] photo blob delete failed:', err.message);
  }
  if (backend === 'maria') {
    await mariaStore.deleteMediaBlob(safe).catch(() => 0);
    return;
  }
  await fs.promises.unlink(path.join(UPLOAD_DIR, safe)).catch(() => undefined);
}

/**
 * Stream a profile photo back. Public and cacheable: an avatar is not
 * private content (the paywall applies to posts, not to a face), and the
 * 1-hour cache keeps repeat page views off the storage layer.
 */
async function readProfilePhoto(username, kind, res) {
  requireDb();
  const photos = await mariaStore.getAccountPhotos(username);
  const key = kind === 'banner' ? photos?.bannerKey : photos?.avatarKey;
  if (!photos || !key) {
    throw new AuthError('not-found', 'No photo here.', 404);
  }
  const stored = await readMediaBytes(key);
  if (!stored) throw new AuthError('not-found', 'That photo is missing.', 404);
  return sendMedia(res, stored.data, stored.type, 'public, max-age=3600');
}

/**
 * Stream the media file behind a post — the paywall's enforcement point.
 * Files are never exposed statically, so this is the only way in.
 *
 * `token` is the signed `?t=` claim from a gated list/detail response: an
 * <img> tag cannot authenticate any other way. It proves *who* the URL was
 * minted for; everything it grants is still re-checked here against the live
 * rows (post active, buyer still entitled, adult gate), so the claim is an
 * identity for the request, never a bypass of the rules.
 */
async function readPostMedia(user, id, res, token) {
  requireDb();
  if (!Number.isInteger(id) || id <= 0) {
    throw new AuthError('not-found', 'No media on that post.', 404);
  }
  const post = await socialStore.getPost(id, { withCountry: false });
  if (!post || post.status === 'removed' || !post.mediaKey) {
    throw new AuthError('not-found', 'No media on that post.', 404);
  }
  const claim = token ? mediaToken.verify(id, token) : null;
  const viewerId = user?.id ?? claim?.accountId ?? null;
  if (post.circleId) {
    const member = viewerId ? await socialStore.isCircleMember(post.circleId, viewerId) : false;
    if (!member) throw new AuthError('not-found', 'No media on that post.', 404);
  }
  // A Bearer request is evaluated live; a claim carries the18+ verdict it was
  // minted with (the route only ever mints after that viewer passed the gate).
  const adultOk = user ? isAdultAllowed(user) : Boolean(claim?.adult);
  if (post.isAdult && !adultOk) {
    throw new AuthError('adult-only', 'This post is for accounts aged 18 and over.', 403);
  }
  const owned =
    post.price <= 0 ||
    (viewerId !== null && post.creatorId === viewerId) ||
    (viewerId !== null &&
      (await socialStore.isEntitled({ purpose: 'post', refId: post.id, accountId: viewerId })));
  if (!owned) {
    throw new AuthError('payment-required', 'Pay to unlock this post.', 402);
  }

  const key = path.basename(post.mediaKey);
  const stored = await readMediaBytes(key);
  if (!stored) {
    throw new AuthError('not-found', 'That file is missing — the creator can re-upload it.', 404);
  }
  return sendMedia(res, stored.data, stored.type);
}

/**
 * The intentionally blurred preview of a post.
 *
 * Unlike `/media`, this route is readable before payment: the whole point is
 * that a locked card shows the shape and colours of the content without
 * revealing anything legible. The preview is generated by the browser at
 * upload time and is irreversible, so handing it to a non-buyer cannot leak
 * the original. Circle membership and the 18+ gate still apply.
 */
async function readPostPreview(user, id, res) {
  requireDb();
  if (!Number.isInteger(id) || id <= 0) {
    throw new AuthError('not-found', 'No preview on that post.', 404);
  }
  const post = await socialStore.getPost(id, { withCountry: false });
  if (!post || post.status === 'removed' || !post.previewKey) {
    throw new AuthError('not-found', 'No preview on that post.', 404);
  }
  if (post.circleId) {
    const member = user ? await socialStore.isCircleMember(post.circleId, user.id) : false;
    if (!member) throw new AuthError('not-found', 'No preview on that post.', 404);
  }
  if (post.isAdult && !isAdultAllowed(user)) {
    throw new AuthError('adult-only', 'This post is for accounts aged 18 and over.', 403);
  }
  const stored = await readMediaBytes(path.basename(post.previewKey));
  if (!stored) {
    throw new AuthError('not-found', 'That preview is missing.', 404);
  }
  return sendMedia(res, stored.data, stored.type, 'private, max-age=300');
}

/** Images only: a teaser is a picture, whatever the original was. */
const PREVIEW_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

/** Delete one stored media object from every backend that might hold it. */
async function removeMediaBytes(rawKey) {
  const key = path.basename(String(rawKey || ''));
  if (!safeKey(key)) return;
  await mediaStore.remove(key).catch(() => undefined);
  if (backend === 'maria') {
    await mariaStore.deleteMediaBlob(key);
  } else {
    await fs.promises.unlink(path.join(UPLOAD_DIR, key)).catch(() => undefined);
  }
}

/**
 * Replace a post's blurred teaser with freshly generated bytes.
 *
 * Shared by the creator's own upgrade and the admin action. It writes the
 * teaser object and then updates *only* `posts.preview_key`; the previous
 * teaser's bytes are removed afterwards, so a regenerate never leaves an
 * orphan and never touches the post's caption, price, owner or access window.
 */
async function storePostPreview(post, { buffer, contentType }) {
  requireDb();
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!PREVIEW_TYPES[mime]) {
    throw new AuthError('preview-type', 'The preview must be a JPEG, PNG or WebP image.', 415);
  }
  if (!buffer || !buffer.length) {
    throw new AuthError('preview-empty', 'That preview is empty.', 400);
  }
  if (buffer.length > PREVIEW_MAX_BYTES) {
    throw new AuthError('preview-too-large', 'Previews must be 4 MB or smaller.', 413);
  }
  if (!post || (post.type !== 'image' && post.type !== 'video') || !post.mediaKey) {
    throw new AuthError('preview-no-media', 'Only image or video posts can have a preview.', 400);
  }
  const key = await saveUpload({ buffer, contentType: mime });
  await socialStore.setPostPreview(post.id, key);
  if (post.previewKey && post.previewKey !== key) {
    await removeMediaBytes(post.previewKey).catch(() => undefined);
  }
  return { previewKey: key, previewUrl: `/api/posts/${post.id}/preview` };
}

/**
 * POST /api/posts/:id/preview (Bearer) raw image bytes → the owner's upgrade.
 *
 * Older posts predate the blurred teaser. The creator's browser generates one
 * from media it can already read and attaches it here; nothing else about the
 * post changes.
 */
async function attachPostPreview(user, id, { buffer, contentType }) {
  requireDb();
  requireUser(user);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AuthError('not-found', 'That post does not exist.', 404);
  }
  const post = await socialStore.getPost(id, { withCountry: false });
  if (!post || post.status === 'removed') {
    throw new AuthError('not-found', 'That post does not exist.', 404);
  }
  if (post.creatorId !== user.id) {
    throw new AuthError('not-yours', 'Only the creator can change this preview.', 403);
  }
  return storePostPreview(post, { buffer, contentType });
}

async function removePost(user, id, { admin = false } = {}) {
  requireDb();
  const post = await socialStore.getPost(id, { withCountry: false });
  if (!post) throw new AuthError('not-found', 'That post no longer exists.', 404);
  if (!admin && post.creatorId !== user?.id) {
    throw new AuthError('forbidden', 'You can only delete your own posts.', 403);
  }
  await socialStore.deletePost(id);
  // Best-effort media cleanup — a failed sweep must not fail the delete.
  try {
    for (const raw of [post.mediaKey, post.previewKey]) {
      if (raw) await removeMediaBytes(raw);
    }
  } catch (err) {
    console.warn('[commerce] media cleanup failed:', err.message);
  }
  return post;
}

/**
 * Media lifecycle sweep.
 *
 * The source of truth is the database: any key still on a post is kept. Blob
 * objects with no post and older than the grace window are deleted, and the
 * legacy `media_blobs` rows that no post references are dropped after the
 * retention window. New uploads are in private object storage, so this does
 * not touch current media.
 *
 * Vercel Blob has no native per-object TTL, so this is the app-level policy.
 * Run it from the daily cron (`/api/cron/media`) or the admin Database panel.
 */
async function pruneMedia({ dryRun = false } = {}) {
  requireDb();
  const graceHours = Math.min(
    24 * 30,
    Math.max(1, Number(process.env.MEDIA_ORPHAN_GRACE_HOURS) || 24),
  );
  const retentionDays = Math.min(
    3650,
    Math.max(1, Number(process.env.MEDIA_RETENTION_DAYS) || 30),
  );
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  // Legacy DB rows first, so the Blob keep-set is the final set of posts.
  const dbDeleted = await mariaStore.purgeMediaBlobs(cutoff, { dryRun });
  const keepKeys = new Set(await mariaStore.listMediaKeys());
  const blob = await mediaStore.prune({
    keepKeys,
    minAgeMs: graceHours * 60 * 60 * 1000,
    dryRun,
  });

  // Local disk is only used in no-database development; clean it too so a
  // developer does not accumulate orphaned test uploads.
  let localDeleted = 0;
  try {
    const entries = await fs.promises.readdir(UPLOAD_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || keepKeys.has(entry.name)) continue;
      const full = path.join(UPLOAD_DIR, entry.name);
      const stat = await fs.promises.stat(full).catch(() => null);
      if (!stat || stat.mtimeMs >= cutoff) continue;
      if (!dryRun) await fs.promises.unlink(full).catch(() => undefined);
      localDeleted += 1;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[commerce] local media sweep failed:', err.message);
  }

  return {
    at: new Date().toISOString(),
    dryRun,
    orphanGraceHours: graceHours,
    retentionDays,
    referencedKeys: keepKeys.size,
    blob,
    database: { deleted: dbDeleted, cutoff: new Date(cutoff).toISOString() },
    local: { deleted: localDeleted },
  };
}

async function assertPostVisible(post, user, { write = false } = {}) {
  if (!post || post.status === 'removed') {
    throw new AuthError('not-found', 'That post is gone.', 404);
  }
  if (post.circleId) {
    const member = user ? await socialStore.isCircleMember(post.circleId, user.id) : false;
    if (!member) throw new AuthError('not-found', 'That post is gone.', 404);
  }
  if (post.isAdult && !isAdultAllowed(user)) {
    throw new AuthError(
      'adult-only',
      write
        ? 'This post is for accounts aged 18 and over.'
        : 'This post is for accounts aged 18 and over.',
      403,
    );
  }
}

async function like(user, id, liked) {
  requireDb();
  requireUser(user);
  const post = await socialStore.getPost(id, { withCountry: false });
  await assertPostVisible(post, user, { write: true });
  return socialStore.likePost(id, user.id, Boolean(liked));
}

async function listComments(user, id) {
  requireDb();
  const post = await socialStore.getPost(id, { withCountry: false });
  await assertPostVisible(post, user);
  return { items: await socialStore.listComments(id) };
}

async function addComment(user, id, body) {
  requireDb();
  requireUser(user);
  const post = await socialStore.getPost(id, { withCountry: false });
  await assertPostVisible(post, user, { write: true });
  const text = String(body ?? '').trim();
  if (!text) throw new AuthError('body', 'Write a comment first.', 400);
  return {
    comment: await socialStore.insertComment({
      postId: id,
      accountId: user.id,
      username: user.username,
      body: text.slice(0, 500),
    }),
  };
}

// ── Creators: follow + subscribe ─────────────────────────────────────────────

/** Public creator card — profile, audience counts, offer and viewer state. */
async function creator(user, id) {
  requireDb();
  // Anonymous creator cards are public and lag-tolerant. A signed-in viewer
  // also gets their follow/subscribe state, which must be read-after-write.
  const found = await socialStore.getCreator(id, user?.id ?? null, { readReplica: !user });
  if (!found) throw new AuthError('not-found', 'That creator does not exist.', 404);
  // The paid 1:1 offer is public (price + pitch), but the contact detail is
  // not: it is revealed only after a booking is paid.
  const offer = await socialStore.getBookingOffer(found.id);
  found.booking = {
    enabled: offer.enabled,
    price: offer.price,
    currency: offer.currency,
    blurb: offer.blurb,
  };
  return { creator: found };
}

async function follow(user, id, following = true) {
  requireDb();
  requireUser(user);
  const found = await socialStore.getCreator(id, user.id);
  if (!found) throw new AuthError('not-found', 'That creator does not exist.', 404);
  if (found.banned) throw new AuthError('banned', 'That account is unavailable.', 403);
  if (found.viewer.isSelf) {
    throw new AuthError('self', 'You cannot follow yourself.', 400);
  }
  return socialStore.followCreator(user.id, id, Boolean(following));
}

/** The creator's own offer: free or paid, how much, how long, what they get. */
async function updateCreatorSubscription(user, patch = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('social', 'Subscriptions are switched off right now.');
  const c = cfg();
  let price = Math.round(Number(patch.price) || 0);
  if (price > 0) price = Math.min(c.maxPrice, Math.max(c.minPrice, price));
  const periodDays = Math.min(365, Math.max(1, Math.trunc(Number(patch.periodDays) || 30)));
  const perk = String(patch.perk ?? '').trim().slice(0, 160);
  const offer = await socialStore.putCreatorSub(user.id, {
    enabled: Boolean(patch.enabled),
    price,
    currency: c.currency,
    periodDays,
    perk,
  });
  return { subscription: offer };
}

async function myCreatorSubscription(user) {
  requireDb();
  requireUser(user);
  return { subscription: await socialStore.getCreatorSub(user.id) };
}

/**
 * Subscribe to a creator. Free offers activate immediately; a priced offer
 * opens the same M-PESA STK charge as a post or a room, and settlement
 * activates the subscription exactly once.
 */
async function subscribe(user, id, { phone } = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('social', 'Subscriptions are switched off right now.');
  const found = await socialStore.getCreator(id, user.id);
  if (!found) throw new AuthError('not-found', 'That creator does not exist.', 404);
  if (found.banned) throw new AuthError('banned', 'That account is unavailable.', 403);
  if (found.viewer.isSelf) {
    throw new AuthError('self', 'You cannot subscribe to yourself.', 400);
  }
  if (!found.subscription.enabled) {
    throw new AuthError('subscriptions-off', 'This creator is not taking subscribers.', 409);
  }
  if (found.viewer.subscribed) {
    throw new AuthError('already-subscribed', 'You already subscribe to this creator.', 409);
  }

  if (found.subscription.price <= 0) {
    const subscription = await socialStore.activateSubscription({
      subscriberId: user.id,
      creatorId: found.id,
      price: 0,
      currency: found.subscription.currency,
      periodDays: found.subscription.periodDays,
    });
    return { subscription, charge: null };
  }

  const opened = await createCharge(user, { purpose: 'sub', refId: found.id, phone });
  return { ...opened, subscription: null };
}

/** Stop renewing; access remains until the paid period ends. */
async function cancelSubscription(user, id) {
  requireDb();
  requireUser(user);
  const current = await socialStore.getSubscription(user.id, id);
  if (!current) throw new AuthError('not-found', 'You are not subscribed to that creator.', 404);
  return { subscription: await socialStore.cancelSubscription(user.id, id) };
}

// ── Charges (the STK push) ───────────────────────────────────────────────────

/**
 * Resolve what a charge is for: `{ payeeId, payeeUsername, amount, owned, … }`.
 * Everything on the platform routes through here, so a new paid thing (say, a
 * paid DM) only needs a new `purpose`.
 *
 * Three purposes exist: `post` and `room` pay a creator; `premium` pays the
 * house and carries its own `premiumDays`.
 */
async function resolveTarget(user, purpose, refId) {
  if (purpose === 'post') {
    const post = await socialStore.getPost(refId, { withCountry: false });
    if (!post || post.status !== 'active') {
      throw new AuthError('not-found', 'That post is no longer available.', 404);
    }
    if (post.isAdult && !isAdultAllowed(user)) {
      throw new AuthError('adult-only', 'This content is for accounts aged 18 and over.', 403);
    }
    const owned = post.price <= 0 || post.creatorId === user.id || (await socialStore.isEntitled({
      purpose: 'post',
      refId: post.id,
      accountId: user.id,
    }));
    return {
      payeeId: post.creatorId,
      payeeUsername: post.creatorName,
      amount: post.price,
      currency: post.currency,
      label: post.caption || 'post',
      owned,
    };
  }

  if (purpose === 'room') {
    const room = await socialStore.getRoomById(refId);
    if (!room) throw new AuthError('not-found', 'That room is no longer available.', 404);
    if (room.status !== 'live') {
      throw new AuthError('room-ended', 'That room has ended.', 409);
    }
    if (room.isAdult && !isAdultAllowed(user)) {
      throw new AuthError('adult-only', '18+ rooms are for accounts aged 18 and over.', 403);
    }
    const owned = room.price <= 0 || room.hostId === user.id || (await socialStore.isEntitled({
      purpose: 'room',
      refId: room.id,
      accountId: user.id,
    }));
    return {
      payeeId: room.hostId,
      payeeUsername: room.hostName,
      amount: room.price,
      currency: room.currency,
      label: room.title,
      owned,
    };
  }

  if (purpose === 'sub') {
    const creator = await socialStore.getCreator(refId, user.id);
    if (!creator) throw new AuthError('not-found', 'That creator does not exist.', 404);
    if (creator.banned) throw new AuthError('banned', 'That account is unavailable.', 403);
    if (creator.viewer.isSelf) {
      throw new AuthError('self', 'You cannot subscribe to yourself.', 400);
    }
    if (!creator.subscription.enabled) {
      throw new AuthError('subscriptions-off', 'This creator is not taking subscribers.', 409);
    }
    return {
      payeeId: creator.id,
      payeeUsername: creator.username,
      amount: creator.subscription.price,
      currency: creator.subscription.currency,
      label: `Subscription · @${creator.username}`,
      owned: creator.viewer.subscribed,
      periodDays: creator.subscription.periodDays,
    };
  }

  if (purpose === 'booking') {
    const booking = await socialStore.getBooking(Number(refId));
    if (!booking) throw new AuthError('not-found', 'That booking no longer exists.', 404);
    if (booking.buyerId !== user.id) {
      throw new AuthError('forbidden', 'That booking belongs to someone else.', 403);
    }
    if (booking.status !== 'pending') {
      throw new AuthError('already-owned', 'That booking has already been handled.', 409);
    }
    if (!cfg().bookings) {
      throw new AuthError('bookings-disabled', 'Paid 1:1 bookings are switched off right now.', 409);
    }
    return {
      payeeId: booking.sellerId,
      payeeUsername: booking.sellerName,
      amount: booking.price,
      currency: booking.currency,
      label: `1:1 with @${booking.sellerName}`,
      owned: false,
    };
  }

  if (purpose === 'premium') {
    const p = settings.get().payment;
    if (!p.enabled || !settings.get().features.premium) {
      throw new AuthError('payments-disabled', 'Premium is switched off right now.', 409);
    }
    // Buying more premium while some is already running is the one thing worth
    // refusing: the price is a fixed subscription, not a top-up, and an open
    // "extend" button next to an active one is how double charges happen.
    const owned = premiumActive(user.premiumUntil);
    return {
      // The house is the payee: there is no creator wallet to credit, the
      // money lands in the collection account the owner settles to their own
      // M-PESA number. `HOUSE_PAYEE` keeps the column's NOT NULL honest.
      payeeId: HOUSE_PAYEE.id,
      payeeUsername: HOUSE_PAYEE.username,
      amount: p.amount,
      currency: p.currency,
      label: p.productName,
      owned,
      premiumDays: Math.max(1, Math.trunc(Number(p.premiumDays) || 30)),
    };
  }

  throw new AuthError('purpose', 'Unknown payment type.', 400);
}

/**
 * Open a charge for one thing and prompt the phone.
 *
 * Order matters: the row exists (with a null checkout id) before Daraja is
 * called, and the unique index on `checkout_request_id` is filled in right
 * after — so a callback arriving in the same millisecond still finds it.
 */
async function createCharge(user, { purpose, refId, phone } = {}) {
  requireDb();
  requireUser(user);
  // The social platform's master switch governs posts and rooms. Premium is
  // bought from the lobby, not the feed, so it answers to its own switch —
  // turning paid content off must not silently stop people renewing.
  if (purpose === 'premium') {
    if (!settings.get().payment.enabled) {
      throw new AuthError('payments-disabled', 'Premium purchases are switched off right now.', 409);
    }
  } else if (!cfg().enabled) {
    throw new AuthError('payments-disabled', 'Paid content is switched off right now.', 409);
  }
  const target = await resolveTarget(user, purpose, Number(refId));
  if (target.owned) {
    throw new AuthError('already-owned', 'You have already paid for this.', 409);
  }
  const amount = target.amount <= 0 ? 0 : Math.round(target.amount);
  if (amount <= 0) {
    throw new AuthError('price', 'That item is free — nothing to pay for.', 400);
  }

  // STK is the only rail — refuse before writing a row when Daraja is not set.
  requireStk();

  // Reuse an open charge: a double-tap on Pay must not start two STK pushes.
  // A prompt dies after 5 minutes, so the row is reusable for that long.
  const open = await socialStore.findOpenCharge({
    purpose,
    refId: Number(refId),
    buyerId: user.id,
    windowMinutes: 5,
  });

  let charge = open;
  if (!charge) {
    // Premium is the whole house take — there is no creator to split with.
    const { commission, net } = purpose === 'premium' ? { commission: amount, net: 0 } : split(amount);
    charge = await socialStore.insertCharge({
      purpose,
      refId: Number(refId),
      buyerId: user.id,
      buyerUsername: user.username,
      payeeId: target.payeeId,
      payeeUsername: target.payeeUsername,
      phone: mpesa.normalizePhone(phone) || '',
      amount,
      currency: target.currency || cfg().currency,
      commission,
      net,
      premiumDays: target.premiumDays ?? null,
      periodDays: target.periodDays ?? null,
    });
  }

  // The booking row is the durable order; point it at its receipt before the
  // callback can arrive.
  if (purpose === 'booking') {
    await socialStore.setBookingCharge(Number(refId), charge.id);
  }

  try {
    const ids = await mpesa.stkPush({
      phone: phone || charge.phone,
      amount,
      accountRef: `MU${user.id}`,
      description: target.label,
    });
    const rows = await mariaStore.query(
      'UPDATE charges SET checkout_request_id = ?, merchant_request_id = ?, phone = ? WHERE id = ? AND status = \'pending\'',
      [ids.checkoutRequestId, ids.merchantRequestId, mpesa.normalizePhone(phone), charge.id],
    );
    if (!rows.affectedRows) {
      // Settled or failed while the push was in flight — report the truth.
      return { charge: await socialStore.getCharge(charge.id) };
    }
  } catch (err) {
    await socialStore.markChargeFailed(charge.id, {
      resultDesc: err.message,
      note: 'stk push rejected',
    });
    throw err instanceof AuthError
      ? err
      : new AuthError(err.code || 'stk-failed', err.message, 502);
  }

  return { charge: await socialStore.getCharge(charge.id) };
}

/**
 * Read one charge back, settling it if Daraja already knows the answer.
 *
 * The client polls this every 3s; the callback usually lands first, but a
 * lost callback must not leave a paid user staring at "pending" forever.
 */
async function chargeStatus(user, id) {
  requireDb();
  requireUser(user);
  const charge = await socialStore.getCharge(id);
  if (!charge || charge.buyerId !== user.id) {
    throw new AuthError('not-found', 'That payment does not exist.', 404);
  }

  if (charge.status === 'pending') {
    if (charge.checkoutRequestId) {
      // Give the callback a head start — asking Daraja on every poll hammers
      // the query endpoint for no reason.
      const ageMs = Date.now() - Date.parse(charge.createdAt);
      if (ageMs > 6000) {
        const result = await mpesa.queryStatus(charge.checkoutRequestId).catch(() => null);
        if (result?.complete) {
          if (result.resultCode === 0) {
            await settle(charge.id, { receipt: result.receipt, resultCode: 0, description: result.description });
          } else {
            await fail(charge.id, { resultCode: result.resultCode, description: result.description });
          }
          return { charge: await socialStore.getCharge(charge.id) };
        }
      }
    }
    // Sweep anything past its expected lifetime so "pending" cannot linger
    // forever — an STK prompt dies after five minutes.
    if (ageExpired(charge)) {
      await socialStore.markChargeFailed(charge.id, { resultDesc: 'Request timed out', note: 'expired' });
      return { charge: await socialStore.getCharge(charge.id) };
    }
  }

  return { charge };
}

/** An STK request dies after 5 minutes — Daraja stops honouring it by then. */
const ageExpired = (charge, windowMs = 5 * 60_000) =>
  Date.now() - Date.parse(charge.createdAt) > windowMs;

/**
 * The settlement: paid row → whatever the charge bought, exactly once.
 * Safe to call from the callback, a status poll and an admin approval — the
 * first one wins the `pending → paid` UPDATE and acts; the rest no-op.
 *
 *   `premium` → stamps `premium_until` on the BUYER (they bought time, not
 *               credit) using the period quoted when the prompt was sent;
 *   `post` / `room` → credits the creator's wallet with the net share.
 *
 * @returns {Promise<boolean>} true when this call moved the money
 */
async function settle(chargeId, { receipt = null, resultCode = 0, description = null, note = null } = {}) {
  const charge = await socialStore.getCharge(chargeId);
  if (!charge) return false;

  const won = await socialStore.markChargePaid(charge.id, {
    receipt,
    resultCode,
    resultDesc: description,
    note,
  });
  if (!won) return false;

  if (charge.purpose === 'premium') {
    const days = Number.isFinite(charge.premiumDays)
      ? charge.premiumDays
      : Number(settings.get().payment.premiumDays) || 30;
    await mariaStore.updateUserFlags(charge.buyerId, { premiumDays: days });
  } else if (charge.purpose === 'sub') {
    const periodDays = Number.isFinite(charge.periodDays) ? charge.periodDays : 30;
    await socialStore.activateSubscription({
      subscriberId: charge.buyerId,
      creatorId: charge.refId,
      chargeId: charge.id,
      price: charge.amount,
      currency: charge.currency,
      periodDays,
    });
    await socialStore.creditWallet(charge.payeeId, charge.net, {
      kind: 'sale',
      chargeId: charge.id,
      memo: `Subscription sale → ${charge.buyerUsername}`,
    });
  } else if (charge.purpose === 'booking') {
    const booking = await socialStore.getBooking(charge.refId);
    const paid = await socialStore.markBookingPaid(charge.refId, { chargeId: charge.id });
    if (paid) {
      await socialStore.creditWallet(charge.payeeId, charge.net, {
        kind: 'sale',
        chargeId: charge.id,
        memo: `1:1 booking → ${charge.buyerUsername}`,
      });
      if (booking) {
        // Every paid booking gets its own two-person room. The room is free and
        // gated by booking membership, so the buyer never pays twice to join.
        try {
          const room = await socialStore.insertRoom({
            title: `1:1 · @${booking.sellerName} + @${booking.buyerName}`,
            kind: 'group',
            hostId: booking.sellerId,
            hostUsername: booking.sellerName,
            price: 0,
            currency: booking.currency,
            isAdult: false,
            maxParticipants: 2,
            bookingId: booking.id,
          });
          await socialStore.setBookingRoom(booking.id, room.slug);
        } catch (err) {
          console.error('[settle] booking room creation failed:', err.message);
        }
      }
    } else {
      console.warn('[settle] booking already settled, skipping credit/room:', charge.refId);
    }
  } else {
    await socialStore.creditWallet(charge.payeeId, charge.net, {
      kind: 'sale',
      chargeId: charge.id,
      memo: `${charge.purpose === 'post' ? 'Post' : 'Room'} sale → ${charge.buyerUsername}`,
    });
  }
  if (charge.purpose === 'post') {
    mariaStore
      .query('UPDATE posts SET purchases = purchases + 1 WHERE id = ?', [charge.refId])
      .catch(() => undefined);
    const post = await socialStore.getPost(charge.refId, { withCountry: false }).catch(() => null);
    const minutes = post?.accessMinutes ?? 60;
    await socialStore.grantPostAccess({
      accountId: charge.buyerId,
      postId: charge.refId,
      chargeId: charge.id,
      accessMinutes: minutes,
    }).catch((err) => console.error('[settle] post access grant failed:', err.message));
  }
  return true;
}

async function fail(chargeId, { resultCode = null, description = null, note = null } = {}) {
  return socialStore.markChargeFailed(chargeId, { resultCode, resultDesc: description, note });
}

// ── Wallet ───────────────────────────────────────────────────────────────────

async function wallet(user) {
  requireDb();
  requireUser(user);
  const [walletRow, entries] = await Promise.all([
    socialStore.getWallet(user.id),
    socialStore.listWalletEntries({ accountId: user.id, size: 50 }),
  ]);
  return { wallet: walletRow, entries: entries.items };
}

/**
 * Withdraw at any time. The amount is reserved the moment it is requested
 * (`balance >= amount` is part of the UPDATE, so the same shilling can never
 * fund two payouts).
 *
 * When Daraja B2C is configured the reservation is immediately sent to the
 * creator's phone and the entry stays `pending` only until Safaricom's result
 * callback records the receipt. When B2C is not configured yet the request is
 * still queued for the owner to send from the M-PESA app — that fallback is
 * explicit in the response (`instant: false`) so the UI never pretends money
 * has already moved.
 */
async function withdraw(user, { phone, amount } = {}) {
  requireDb();
  requireUser(user);
  const value = Math.round(Number(amount) || 0);
  if (value < 1) {
    throw new AuthError('amount', 'Enter the amount you want to withdraw.', 400);
  }
  const normalized = mpesa.normalizePhone(phone);
  if (!mpesa.isValidPhone(normalized)) {
    throw new AuthError('phone', 'Enter the M-PESA number to receive the payout, e.g. 0712 345 678.', 400);
  }

  const instant = mpesa.payoutsConfigured();
  const ref = instant
    ? `matchup-payout-${user.id}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
    : null;
  const entry = await socialStore.reserveWithdrawal(user.id, value, {
    phone: normalized,
    memo: instant ? `Instant payout to ${normalized}` : `Payout to ${normalized}`,
    providerRef: ref,
  });
  if (!entry) {
    throw new AuthError('insufficient', 'That is more than your available balance.', 400);
  }
  if (!instant) return { entry, instant: false };

  try {
    const sent = await mpesa.b2cPayment({
      phone: normalized,
      amount: value,
      originatorId: ref,
      remarks: 'Matchup creator payout',
    });
    const updated = await socialStore.markWithdrawalSent(entry.id, {
      conversationId: sent.conversationId,
      memo: `Instant payout to ${normalized} — waiting for M-PESA`,
    });
    return { entry: updated || entry, instant: true };
  } catch (err) {
    // An ambiguous network/5xx error may mean Safaricom accepted the payout
    // and the callback is still on its way. Refunding here could pay the
    // creator twice, so keep the reservation pending and let the callback
    // (or the owner) settle it.
    if (err.ambiguous) {
      const pending = await socialStore
        .markWithdrawalSent(entry.id, {
          memo: `Instant payout to ${normalized} — awaiting M-PESA confirmation`,
        })
        .catch(() => entry);
      return { entry: pending || entry, instant: true, pending: true };
    }
    // The money never left Safaricom: put the reservation straight back so a
    // failed payout cannot strand the creator's balance.
    await socialStore
      .settleWithdrawal(entry.id, 'failed', {
        resultCode: err.code || 'payout',
        description: String(err.message || 'Payout failed.').slice(0, 160),
        memo: `Payout failed — balance restored (${normalized})`,
      })
      .catch(() => undefined);
    throw new AuthError(
      'payout-failed',
      `${err.message || 'M-PESA could not send the payout.'} Your balance was restored.`,
      502,
    );
  }
}

/**
 * Send an existing pending withdrawal through B2C. Used by the dashboard
 * "approve" action so an owner click is an actual payment, not a status flip.
 *
 * @returns {Promise<object>} the ledger row (still pending until the callback)
 */
async function sendPayout(entryId) {
  requireDb();
  if (!mpesa.payoutsConfigured()) {
    throw new AuthError(
      'payout-not-configured',
      'Instant B2C payouts are not configured — add the B2C shortcode, initiator and security credential in Settings, or send this payout from the M-PESA app and mark it paid.',
      503,
    );
  }
  const entry = await socialStore.getWalletEntry(entryId);
  if (!entry || entry.kind !== 'withdrawal') {
    throw new AuthError('not-found', 'That payout does not exist.', 404);
  }
  if (entry.status !== 'pending') {
    throw new AuthError('not-pending', 'That payout has already been processed.', 409);
  }
  if (!entry.phone) {
    throw new AuthError('phone', 'That payout has no destination phone number.', 400);
  }
  // A reservation that already carries an originator id was submitted by the
  // instant-withdraw path. Sending it again from the dashboard would pay the
  // creator twice; wait for the B2C result instead.
  if (entry.providerRef) {
    throw new AuthError(
      'already-sent',
      'This payout was already submitted to M-PESA automatically — wait for the result instead of sending it twice.',
      409,
    );
  }
  const ref = `matchup-payout-${entry.accountId}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  // Claim before the call: a fast result callback must find the row, and two
  // racing clicks must produce exactly one sender.
  const claimed = await socialStore.setWithdrawalProviderRef(entry.id, ref);
  if (!claimed) {
    const latest = await socialStore.getWalletEntry(entry.id);
    if (latest?.status !== 'pending') {
      throw new AuthError('not-pending', 'That payout has already been processed.', 409);
    }
    throw new AuthError(
      'already-sent',
      'This payout was already submitted to M-PESA automatically — wait for the result instead of sending it twice.',
      409,
    );
  }
  let sent;
  try {
    sent = await mpesa.b2cPayment({
      phone: entry.phone,
      amount: Math.abs(entry.amount),
      originatorId: ref,
      remarks: 'Matchup creator payout',
    });
  } catch (err) {
    if (err.ambiguous) {
      await socialStore
        .markWithdrawalSent(entry.id, {
          memo: `Instant payout to ${entry.phone} — awaiting M-PESA confirmation`,
        })
        .catch(() => undefined);
      throw new AuthError(
        'payout-unconfirmed',
        'M-PESA did not confirm the request. It may still complete — check the M-PESA statement before retrying.',
        502,
      );
    }
    // Definite refusal: no callback is coming, so release the claim. A retry
    // can then send, and an owner approval will not be mistaken for a
    // reconciliation of an already-submitted payout.
    await socialStore.clearWithdrawalProviderRef(entry.id).catch(() => undefined);
    throw err;
  }
  const updated = await socialStore.markWithdrawalSent(entry.id, {
    conversationId: sent.conversationId,
    memo: `Instant payout to ${entry.phone} — waiting for M-PESA`,
  });
  return updated || entry;
}

/**
 * Apply a B2C result callback. Success keeps the reservation and records the
 * M-PESA receipt; failure refunds it. Unknown ids are ACKed by the route.
 */
async function payoutResult(payload) {
  requireDb();
  const parsed = mpesa.parsePayoutResult(payload);
  if (!parsed) return { handled: false };
  const entry = await socialStore.getWithdrawalByProviderRef(parsed.originatorId);
  if (!entry) return { handled: false };
  if (parsed.resultCode === 0) {
    const updated = await socialStore.settleWithdrawal(entry.id, 'approved', {
      receipt: parsed.receipt,
      resultCode: 0,
      description: parsed.description || 'Payout completed.',
      conversationId: parsed.conversationId,
      memo: `M-PESA payout to ${entry.phone || 'creator'}${parsed.receipt ? ` · ${parsed.receipt}` : ''}`,
    });
    return { handled: Boolean(updated), entry: updated };
  }
  const updated = await socialStore.settleWithdrawal(entry.id, 'failed', {
    resultCode: parsed.resultCode,
    description: parsed.description || 'Payout failed.',
    conversationId: parsed.conversationId,
    memo: `Payout failed — balance restored (${entry.phone || 'creator'})`,
  });
  return { handled: Boolean(updated), entry: updated };
}

// ── Friend circles ───────────────────────────────────────────────────────────

async function createCircle(user, { name, description } = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('circles', 'Friend circles are switched off right now.');
  const clean = String(name ?? '').trim().slice(0, 60);
  if (!clean) throw new AuthError('name', 'Give your circle a name.', 400);
  const circle = await socialStore.insertCircle({
    ownerId: user.id,
    ownerName: user.username,
    name: clean,
    description: String(description ?? '').trim().slice(0, 200),
  });
  return { circle };
}

async function circles(user) {
  requireDb();
  requireUser(user);
  return { items: await socialStore.listCirclesForAccount(user.id) };
}

async function circle(user, id) {
  requireDb();
  requireUser(user);
  const found = await socialStore.getCircle(id);
  if (!found) throw new AuthError('not-found', 'That circle does not exist.', 404);
  if (!(await socialStore.isCircleMember(found.id, user.id))) {
    throw new AuthError('not-member', 'You are not a member of that circle.', 403);
  }
  const members = await socialStore.listCircleMembers(found.id);
  return {
    circle: found,
    members,
    viewer: { isOwner: found.ownerId === user.id },
  };
}

async function addCircleMember(user, id, { username } = {}) {
  requireDb();
  requireUser(user);
  const found = await socialStore.getCircle(id);
  if (!found) throw new AuthError('not-found', 'That circle does not exist.', 404);
  if (found.ownerId !== user.id) {
    throw new AuthError('forbidden', 'Only the circle owner can add friends.', 403);
  }
  const name = String(username ?? '').trim();
  if (!name) throw new AuthError('username', 'Enter the username to add.', 400);
  const account = await mariaStore.findAccountByUsername(name);
  if (!account) throw new AuthError('not-found', 'No account has that username.', 404);
  if (account.banned) throw new AuthError('banned', 'That account is unavailable.', 403);
  if (account.id === user.id) {
    throw new AuthError('self', 'You are already in your own circle.', 400);
  }
  const members = await socialStore.addCircleMember({
    circleId: found.id,
    accountId: account.id,
    username: account.username,
    role: 'member',
  });
  return { circle: found, members };
}

async function removeCircleMember(user, id, accountId) {
  requireDb();
  requireUser(user);
  const found = await socialStore.getCircle(id);
  if (!found) throw new AuthError('not-found', 'That circle does not exist.', 404);
  const target = Number(accountId);
  const isSelf = target === user.id;
  if (!isSelf && found.ownerId !== user.id) {
    throw new AuthError('forbidden', 'Only the circle owner can remove members.', 403);
  }
  if (target === found.ownerId) {
    throw new AuthError('owner', 'The owner cannot leave their own circle.', 400);
  }
  await socialStore.removeCircleMember(found.id, target);
  return { circle: found, members: await socialStore.listCircleMembers(found.id) };
}

async function joinCircle(user, { code } = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('circles', 'Friend circles are switched off right now.');
  const found = await socialStore.getCircleByInvite(code);
  if (!found) throw new AuthError('not-found', 'That invite code is not valid.', 404);
  if (await socialStore.isCircleMember(found.id, user.id)) {
    return { circle: found, joined: false };
  }
  await socialStore.addCircleMember({
    circleId: found.id,
    accountId: user.id,
    username: user.username,
    role: 'member',
  });
  return { circle: await socialStore.getCircle(found.id), joined: true };
}

async function circleFeed(user, id, { page, size, adult } = {}) {
  requireDb();
  requireUser(user);
  const found = await socialStore.getCircle(id);
  if (!found) throw new AuthError('not-found', 'That circle does not exist.', 404);
  if (!(await socialStore.isCircleMember(found.id, user.id))) {
    throw new AuthError('not-member', 'You are not a member of that circle.', 403);
  }
  const wantsAdult = adult === true || adult === '1' || adult === 1;
  const showAdult = wantsAdult && isAdultAllowed(user);
  const result = await socialStore.listPosts({
    page,
    size,
    circleId: found.id,
    adult: showAdult,
  });
  const items = await socialStore.decorateForViewer(result.items, user.id, isAdultAllowed(user));
  return { ...result, items };
}

async function circleRooms(user, id) {
  requireDb();
  requireUser(user);
  if (!(await socialStore.isCircleMember(id, user.id))) {
    throw new AuthError('not-member', 'You are not a member of that circle.', 403);
  }
  const result = await socialStore.listRooms({ circleId: id, status: 'live' });
  return { items: result.items };
}

// ── Paid 1:1 bookings ────────────────────────────────────────────────────────

async function myBookingOffer(user) {
  requireDb();
  requireUser(user);
  return { offer: await socialStore.getBookingOffer(user.id) };
}

async function updateBookingOffer(user, patch = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('bookings', 'Paid 1:1 bookings are switched off right now.');
  const c = cfg();
  let price = Math.round(Number(patch.price) || 0);
  if (price > 0) price = Math.min(c.maxPrice, Math.max(c.minPrice, price));
  const enabled = Boolean(patch.enabled);
  if (enabled && price <= 0) {
    throw new AuthError('price', 'Set a price above zero before turning bookings on.', 400);
  }
  const offer = await socialStore.putBookingOffer(user.id, {
    enabled,
    price,
    currency: c.currency,
    blurb: String(patch.blurb ?? '').trim().slice(0, 200),
    contact: String(patch.contact ?? '').trim().slice(0, 120),
  });
  return { offer };
}

async function createBooking(user, { sellerId, note } = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('bookings', 'Paid 1:1 bookings are switched off right now.');
  const id = Number(sellerId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AuthError('seller', 'Pick someone to book.', 400);
  }
  if (id === user.id) {
    throw new AuthError('self', 'You cannot book yourself.', 400);
  }
  const seller = await socialStore.getCreator(id, user.id);
  if (!seller) throw new AuthError('not-found', 'That account does not exist.', 404);
  if (seller.banned) throw new AuthError('banned', 'That account is unavailable.', 403);
  const offer = await socialStore.getBookingOffer(id);
  if (!offer.enabled || offer.price <= 0) {
    throw new AuthError('bookings-off', 'That person is not taking 1:1 bookings.', 409);
  }
  const booking = await socialStore.insertBooking({
    sellerId: id,
    sellerUsername: seller.username,
    buyerId: user.id,
    buyerUsername: user.username,
    price: offer.price,
    currency: offer.currency,
    note: String(note ?? '').trim().slice(0, 200),
  });
  return { booking };
}

/** Contact details are only visible to the two participants, and only after payment. */
function sanitizeBooking(booking, viewerId) {
  const viewerIsSeller = booking.sellerId === viewerId;
  const settled = ['paid', 'completed'].includes(booking.status);
  return {
    ...booking,
    role: viewerIsSeller ? 'seller' : 'buyer',
    sellerContact: settled ? booking.sellerContact : null,
    buyerPhone: viewerIsSeller && settled ? booking.buyerPhone : null,
  };
}

async function listBookings(user, { role, page, size } = {}) {
  requireDb();
  requireUser(user);
  const result = await socialStore.listBookingsForAccount(user.id, { role, page, size });
  return {
    ...result,
    items: result.items.map((booking) => sanitizeBooking(booking, user.id)),
  };
}

async function bookingDetail(user, id) {
  requireDb();
  requireUser(user);
  const booking = await socialStore.getBooking(id);
  if (!booking || (booking.sellerId !== user.id && booking.buyerId !== user.id)) {
    throw new AuthError('not-found', 'That booking does not exist.', 404);
  }
  return { booking: sanitizeBooking(booking, user.id) };
}

async function completeBooking(user, id) {
  requireDb();
  requireUser(user);
  const booking = await socialStore.getBooking(id);
  if (!booking || (booking.sellerId !== user.id && booking.buyerId !== user.id)) {
    throw new AuthError('not-found', 'That booking does not exist.', 404);
  }
  if (booking.status !== 'paid') {
    throw new AuthError('not-paid', 'Only a paid booking can be completed.', 409);
  }
  const updated = await socialStore.completeBooking(booking.id);
  return { booking: sanitizeBooking(updated, user.id) };
}

async function cancelBooking(user, id) {
  requireDb();
  requireUser(user);
  const booking = await socialStore.getBooking(id);
  if (!booking || booking.buyerId !== user.id) {
    throw new AuthError('not-found', 'That booking does not exist.', 404);
  }
  const cancelled = await socialStore.cancelBooking(booking.id, user.id);
  if (!cancelled) {
    throw new AuthError('not-pending', 'Only a pending booking can be cancelled.', 409);
  }
  return { booking: sanitizeBooking(await socialStore.getBooking(booking.id), user.id) };
}

// ── Rooms ────────────────────────────────────────────────────────────────────

async function createRoom(user, input = {}) {
  requireDb();
  requireUser(user);
  requireEnabled('groups', 'Group calls are switched off right now.');

  const c = cfg();
  const kind = input.kind === 'conference' ? 'conference' : 'group';
  const isAdult = Boolean(input.isAdult);
  if (isAdult) {
    if (!c.adult) {
      throw new AuthError('adult-disabled', '18+ rooms are switched off on this platform.', 409);
    }
    if (!isAdultAllowed(user)) {
      throw new AuthError('adult-only', '18+ rooms are for accounts aged 18 and over.', 403);
    }
  }
  const title = String(input.title ?? '').trim().slice(0, 80);
  if (!title) throw new AuthError('title', 'Give the room a title.', 400);

  let price = Math.round(Number(input.price) || 0);
  if (price > 0) price = Math.min(c.maxPrice, Math.max(c.minPrice, price));

  // Circle live rooms are private to the group and free to its members.
  let circleId = null;
  if (input.circleId != null && input.circleId !== '') {
    circleId = Number(input.circleId);
    if (!Number.isInteger(circleId) || circleId <= 0) {
      throw new AuthError('circle', 'That circle does not exist.', 400);
    }
    if (!c.circles) {
      throw new AuthError('circles-disabled', 'Circles are switched off right now.', 409);
    }
    if (!(await socialStore.isCircleMember(circleId, user.id))) {
      throw new AuthError('not-member', 'Join that circle before going live in it.', 403);
    }
    price = 0;
  }

  return socialStore.insertRoom({
    title,
    kind,
    hostId: user.id,
    hostUsername: user.username,
    price,
    currency: c.currency,
    isAdult,
    maxParticipants: Number(input.max) || (kind === 'conference' ? 8 : 6),
    circleId,
  });
}

async function rooms(user, { kind, adult } = {}) {
  requireDb();
  const wantsAdult = adult === true || adult === '1' || adult === 1;
  const showAdult = wantsAdult && isAdultAllowed(user);
  const result = await socialStore.listRooms({
    kind: kind === 'conference' ? 'conference' : kind === 'group' ? 'group' : '',
    status: 'live',
    adult: showAdult ? null : false,
  });
  return { items: result.items };
}

/** `{ entitled, canEnter, reason }` — the gate `rooms.js` calls on entry. */
async function roomAccess(user, room) {
  if (!user || typeof user.id !== 'number') {
    return { entitled: false, canEnter: false, reason: 'unauthorized' };
  }
  if (!cfg().enabled || !cfg().groups) {
    return { entitled: false, canEnter: false, reason: 'groups-disabled' };
  }
  if (room.status !== 'live') return { entitled: false, canEnter: false, reason: 'room-ended' };
  if (room.isAdult && !isAdultAllowed(user)) {
    return { entitled: false, canEnter: false, reason: 'adult-only' };
  }
  // A paid 1:1 booking room is for the two people on the booking, nobody else.
  if (room.bookingId) {
    const booking = await socialStore.getBooking(room.bookingId);
    const participant =
      booking && (booking.sellerId === user.id || booking.buyerId === user.id);
    if (!participant || !['paid', 'completed'].includes(booking.status)) {
      return { entitled: false, canEnter: false, reason: 'booking-only' };
    }
    return { entitled: true, canEnter: true };
  }
  // Circle rooms are private to the friend group.
  if (room.circleId) {
    const member = await socialStore.isCircleMember(room.circleId, user.id);
    return member
      ? { entitled: true, canEnter: true }
      : { entitled: false, canEnter: false, reason: 'not-member' };
  }
  if (room.hostId === user.id) return { entitled: true, canEnter: true };
  if (room.price <= 0) return { entitled: true, canEnter: true };
  const entitled = await socialStore.isEntitled({
    purpose: 'room',
    refId: room.id,
    accountId: user.id,
  });
  return entitled
    ? { entitled: true, canEnter: true }
    : { entitled: false, canEnter: false, reason: 'payment-required' };
}

async function roomInfo(user, slug) {
  requireDb();
  const room = await socialStore.getRoomBySlug(slug);
  if (!room) throw new AuthError('not-found', 'That room does not exist.', 404);
  if (room.isAdult && !isAdultAllowed(user)) {
    throw new AuthError('adult-only', '18+ rooms are for accounts aged 18 and over.', 403);
  }
  const access = await roomAccess(user, room);
  return {
    room,
    entitled: access.entitled,
    canEnter: access.canEnter,
    reason: access.reason ?? null,
  };
}

module.exports = {
  init,
  backend,
  split,
  isAdultAllowed,
  // posts
  saveUpload,
  saveProfilePhoto,
  deleteProfilePhoto,
  readProfilePhoto,
  readMediaBytes,
  sendMedia,
  isMediaKey,
  mediaContentTypes,
  createPost,
  feed,
  mine,
  postDetail,
  readPostMedia,
  readPostPreview,
  storePostPreview,
  attachPostPreview,
  removePost,
  pruneMedia,
  like,
  listComments,
  addComment,
  // creators
  creator,
  follow,
  updateCreatorSubscription,
  myCreatorSubscription,
  subscribe,
  cancelSubscription,
  // charges
  createCharge,
  chargeStatus,
  settle,
  fail,
  // wallet
  wallet,
  withdraw,
  sendPayout,
  payoutResult,
  // friend circles
  createCircle,
  circles,
  circle,
  addCircleMember,
  removeCircleMember,
  joinCircle,
  circleFeed,
  circleRooms,
  // paid 1:1 bookings
  myBookingOffer,
  updateBookingOffer,
  createBooking,
  listBookings,
  bookingDetail,
  completeBooking,
  cancelBooking,
  // rooms
  createRoom,
  rooms,
  roomInfo,
  roomAccess,
};
