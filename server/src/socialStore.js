/**
 * Social platform storage — posts, charges, wallets and rooms.
 *
 * The tables live in `mariaStore.js` (one schema, one boot pass) but the
 * queries live here so the money code stays in one readable file. Both share
 * the bounded primary pool through `mariaStore.query()`; explicitly
 * lag-tolerant public reads may use the optional replica through
 * `mariaStore.queryRead()`. Money, auth and entitlement reads never do.
 *
 * Money rules enforced by this module, not by callers:
 *   • `balance` only ever moves with `UPDATE … SET balance = balance ± ?`,
 *     so two sales landing on the same wallet at the same instant cannot lose
 *     an update (read-modify-write would).
 *   • A charge flips `pending → paid` exactly once: the UPDATE carries
 *     `AND status = 'pending'`, and the winner (affectedRows === 1) is the
 *     only one credited. The M-PESA callback may be retried — that is safe.
 *   • A withdrawal reserves its amount (`balance >= ?` in the WHERE clause),
 *     so a balance can never go negative from a payout request.
 *
 * Everything is `async` and throws `err.code === 'DB_UNAVAILABLE'` with no
 * database configured — `commerce.js` turns that into the usual 503 envelope.
 */
const mariaStore = require('./mariaStore');
const crypto = require('crypto');
const mediaToken = require('./mediaToken');

const query = (...args) => mariaStore.query(...args);
/** Explicit opt-in: only lag-tolerant public reads should use this. */
const readQuery = (...args) => mariaStore.queryRead(...args);

// ── Mapping ──────────────────────────────────────────────────────────────────

/** DECIMAL columns come back as strings — every money value is normalized. */
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const iso = (value) => (value ? new Date(value).toISOString() : null);

function mapPost(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    creatorId: Number(row.account_id),
    creatorName: row.username,
    creatorCountry: row.country || '',
    creatorBanned: Boolean(row.creator_banned),
    // The creator's photo on every card — null falls back to the initial.
    creatorAvatarUrl: row.avatar_key ? photoUrl(row.username, 'avatar') : null,
    type: row.type,
    caption: row.caption || '',
    mediaKey: row.media_key || null,
    previewKey: row.preview_key || null,
    linkUrl: row.link_url || null,
    /** Non-null: a circle-only post. Never returned by the public feed. */
    circleId: row.circle_id == null ? null : Number(row.circle_id),
    price: num(row.price),
    currency: row.currency || 'KES',
    /** Paid access window in minutes; null means pre-timed-access forever. */
    accessMinutes: row.access_minutes == null ? null : Number(row.access_minutes),
    isAdult: Boolean(row.is_adult),
    isSensitive: Boolean(row.is_sensitive),
    status: row.status,
    views: Number(row.views) || 0,
    likes: Number(row.likes_n) || 0,
    comments: Number(row.comments_n) || 0,
    purchases: Number(row.purchases) || 0,
    createdAt: iso(row.created_at),
  };
}

/** Public URL for one profile photo — mirrors `accounts.photoUrl`. */
function photoUrl(username, kind) {
  return `/api/profile/${encodeURIComponent(String(username || ''))}/photo/${kind === 'banner' ? 'banner' : 'avatar'}`;
}

function mapCharge(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    purpose: row.purpose,
    refId: Number(row.ref_id),
    buyerId: Number(row.buyer_account_id),
    buyerUsername: row.buyer_username,
    payeeId: Number(row.payee_account_id),
    payeeUsername: row.payee_username,
    phone: row.phone,
    amount: num(row.amount),
    currency: row.currency || 'KES',
    commission: num(row.commission),
    net: num(row.net),
    premiumDays: row.premium_days == null ? null : Number(row.premium_days),
    periodDays: row.period_days == null ? null : Number(row.period_days),
    status: row.status,
    checkoutRequestId: row.checkout_request_id || null,
    mpesaRef: row.mpesa_receipt || null,
    error: row.result_desc || null,
    note: row.note || null,
    createdAt: iso(row.created_at),
    paidAt: iso(row.paid_at),
  };
}

function mapWallet(row) {
  if (!row) return null;
  return {
    accountId: Number(row.account_id),
    username: row.username || '',
    balance: num(row.balance),
    lifetimeIn: num(row.lifetime_in),
    /** Reserved + approved withdrawals (kept for existing callers). */
    lifetimeOut: num(row.lifetime_out),
    /** Approved withdrawals only — money that actually left the owner. */
    paidOut: num(row.paid_out),
    /** Pending reservations not yet paid. */
    pendingOut: num(row.pending_out),
    updatedAt: iso(row.updated_at),
  };
}

function mapEntry(row) {
  if (!row) return null;
  // Rows written before the destination-phone column existed carry the
  // number only inside the memo ("Payout to 2547…"). Recover it so a legacy
  // reservation can still be paid by B2C and shown in the dashboard.
  const memoPhone = String(row.memo || '').match(/\b(254(?:7|1)\d{8})\b/);
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    amount: num(row.amount),
    kind: row.kind,
    status: row.status,
    chargeId: row.charge_id == null ? null : Number(row.charge_id),
    memo: row.note || row.memo || null,
    phone: row.phone || (memoPhone ? memoPhone[1] : null),
    providerRef: row.provider_ref || null,
    providerConversation: row.provider_conversation || null,
    receipt: row.receipt || null,
    resultCode: row.result_code == null ? null : String(row.result_code),
    resultDesc: row.result_desc || null,
    createdAt: iso(row.created_at),
  };
}

function mapRoom(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    hostId: Number(row.host_account_id),
    hostName: row.host_username,
    price: num(row.price),
    currency: row.currency || 'KES',
    isAdult: Boolean(row.is_adult),
    maxParticipants: Number(row.max_participants) || 6,
    /** Set for friend-circle rooms and paid 1:1 booking rooms. */
    circleId: row.circle_id == null ? null : Number(row.circle_id),
    bookingId: row.booking_id == null ? null : Number(row.booking_id),
    status: row.status,
    createdAt: iso(row.created_at),
    endedAt: iso(row.ended_at),
  };
}

function mapComment(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    postId: Number(row.post_id),
    username: row.username,
    // The commenter's photo when they have one — same URL shape as posts.
    avatarUrl: row.avatar_key ? photoUrl(row.username, 'avatar') : null,
    body: row.body,
    status: row.status,
    createdAt: iso(row.created_at),
  };
}

// ── Pagination helpers ───────────────────────────────────────────────────────

const pageSize = (size, fallback = 20) =>
  Math.min(50, Math.max(1, Number(size) || fallback));
const pageNumber = (page) => Math.max(1, Number(page) || 1);

// ── Posts ────────────────────────────────────────────────────────────────────

async function insertPost({
  accountId,
  username,
  type = 'text',
  caption = '',
  mediaKey = null,
  previewKey = null,
  linkUrl = null,
  price = 0,
  currency = 'KES',
  isAdult = false,
  isSensitive = false,
  accessMinutes = null,
  circleId = null,
}) {
  const res = await query(
    `INSERT INTO posts
       (account_id, username, type, caption, media_key, preview_key, link_url, price, currency,
        is_adult, is_sensitive, access_minutes, circle_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      accountId,
      username,
      type,
      String(caption).slice(0, 2000),
      mediaKey,
      previewKey,
      linkUrl,
      Math.max(0, num(price)),
      currency,
      isAdult ? 1 : 0,
      isSensitive ? 1 : 0,
      // Paid posts are always timed (1–1440 min); free posts carry a null window.
      accessMinutes == null
        ? null
        : Math.min(1440, Math.max(1, Math.trunc(Number(accessMinutes) || 60))),
      circleId == null ? null : Number(circleId),
    ],
  );
  return getPost(res.insertId);
}

async function getPost(id, { withCountry = true } = {}) {
  const rows = await query(
    `SELECT p.*, ${withCountry ? 'a.country AS country, a.banned_at AS creator_banned, a.avatar_key,' : ''}
            (SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id) AS like_count,
            (SELECT COUNT(*) FROM post_comments c WHERE c.post_id = p.id AND c.status = 'active') AS comment_count
       FROM posts p
       ${withCountry ? 'LEFT JOIN accounts a ON a.id = p.account_id' : ''}
      WHERE p.id = ?
      LIMIT 1`,
    [Number(id)],
  );
  const row = rows[0];
  if (!row) return null;
  const mapped = mapPost(row);
  mapped.likes = Number(row.like_count) || mapped.likes;
  mapped.comments = Number(row.comment_count) || mapped.comments;
  return mapped;
}

/**
 * One page of the feed.
 *
 * Default (no flags) is the public feed: `active` posts, adult hidden.
 * `creatorId + all` is "my posts" (the creator sees their own hidden rows);
 * `status` is the dashboard's lens — `'all'` means no filter at all.
 * Adult posts are excluded unless `adult` is requested, so the viewer's
 * switch decides and the server never hands them to a feed that did not ask.
 */
async function listPosts({
  page = 1,
  size = 20,
  q = '',
  adult = false,
  creatorId = null,
  circleId = null,
  includeCircles = false,
  all = false,
  status = '',
  readReplica = false,
} = {}) {
  const limit = pageSize(size);
  const offset = (pageNumber(page) - 1) * limit;
  // The public feed tolerates a few seconds of replica lag; "my posts",
  // moderation and anything just written stay on the primary.
  const read = readReplica ? readQuery : query;

  const where = [];
  const params = [];

  if (circleId) {
    where.push('p.circle_id = ?');
    params.push(Number(circleId));
  } else if (!includeCircles) {
    // Circle posts are private by default — only their own feed asks for them.
    where.push('p.circle_id IS NULL');
  }
  if (creatorId) {
    where.push('p.account_id = ?');
    params.push(Number(creatorId));
  }
  if (status && status !== 'all') {
    where.push('p.status = ?');
    params.push(status);
  } else if (status !== 'all') {
    if (creatorId && all) where.push("p.status <> 'removed'");
    else where.push("p.status = 'active'");
  }
  if (!adult) where.push('p.is_adult = 0');
  if (q) {
    where.push('(p.caption LIKE ? OR p.username LIKE ?)');
    const like = `%${String(q).replace(/[%_]/g, (m) => `\\${m}`)}%`;
    params.push(like, like);
  }

  // An empty `where` is the legitimate "every post, every status" case the
  // dashboard's All filter asks for — `WHERE` with nothing after it is a
  // syntax error, not a match-everything clause.
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [countRows] = await read(
    `SELECT COUNT(*) AS total FROM posts p ${whereSql}`,
    params,
  );
  const rows = await read(
    `SELECT p.*, a.country AS country, a.banned_at AS creator_banned,
            a.avatar_key,
            (SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id) AS like_count,
            (SELECT COUNT(*) FROM post_comments c WHERE c.post_id = p.id AND c.status = 'active') AS comment_count
       FROM posts p
       LEFT JOIN accounts a ON a.id = p.account_id
       ${whereSql}
      ORDER BY p.id DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  const items = rows.map((row) => {
    const mapped = mapPost(row);
    mapped.likes = Number(row.like_count) || mapped.likes;
    mapped.comments = Number(row.comment_count) || mapped.comments;
    return mapped;
  });
  return { items, total: Number(countRows?.total) || 0, page: pageNumber(page), size: limit };
}

/** Feed items → viewer-specific flags in two batched queries, not 2×N. */
async function decorateForViewer(posts, accountId, adultOk = false) {
  if (!posts.length) return posts;
  // `mediaUrl` follows the same rule as the detail route: a viewer who may
  // see the media (free, or paid for) gets the gated URL; everyone else gets
  // null. Without this the feed/explore lists never carry a URL at all and
  // every image post would render its "Media unavailable" fallback.
  // A *paid* URL additionally carries `?t=` — an <img> tag cannot send a
  // Bearer header, so the claim is the only proof the media route will see.
  const urlFor = (p, owned) => {
    if (!owned || !p.mediaKey) return null;
    const claim = p.price > 0 && accountId ? `?t=${mediaToken.mint(p.id, accountId, adultOk)}` : '';
    return `/api/posts/${p.id}/media${claim}`;
  };
  const creatorIds = [...new Set(posts.map((p) => Number(p.creatorId)))].filter(Boolean);
  const creatorPlaceholders = creatorIds.map(() => '?').join(',');
  const [offers, followingRows] = await Promise.all([
    creatorIds.length
      ? query(
          `SELECT account_id, enabled, price, currency, period_days
             FROM creator_subs WHERE account_id IN (${creatorPlaceholders})`,
          creatorIds,
        )
      : Promise.resolve([]),
    accountId && creatorIds.length
      ? query(
          `SELECT creator_id FROM follows
            WHERE follower_id = ? AND creator_id IN (${creatorPlaceholders})`,
          [accountId, ...creatorIds],
        )
      : Promise.resolve([]),
  ]);
  const offerMap = new Map(
    offers.map((row) => [
      Number(row.account_id),
      {
        enabled: Boolean(row.enabled),
        price: num(row.price),
        currency: row.currency || 'KES',
        periodDays: Number(row.period_days) || 30,
      },
    ]),
  );
  const followingSet = new Set(followingRows.map((r) => Number(r.creator_id)));
  const defaultOffer = { enabled: false, price: 0, currency: 'KES', periodDays: 30 };
  const annotateCreator = (p, extra) => ({
    ...p,
    // The preview is intentionally low-resolution and blurred, so it is safe
    // to send to everyone — including a viewer who has not paid yet.
    previewUrl: p.previewKey ? `/api/posts/${p.id}/preview` : null,
    creatorFollowing: followingSet.has(Number(p.creatorId)),
    creatorSubscribed: Boolean(extra.creatorSubscribed),
    creatorSubscription: offerMap.get(Number(p.creatorId)) || defaultOffer,
    ...extra,
  });

  if (!accountId) {
    return posts.map((p) =>
      annotateCreator(p, {
        creatorSubscribed: false,
        liked: false,
        owned: p.price <= 0,
        mediaUrl: urlFor(p, p.price <= 0),
      }),
    );
  }
  const ids = posts.map((p) => p.id);
  const placeholders = ids.map(() => '?').join(',');
  const [likes, owned, subscribed] = await Promise.all([
    query(
      `SELECT post_id FROM post_likes WHERE account_id = ? AND post_id IN (${placeholders})`,
      [accountId, ...ids],
    ),
    query(
      `SELECT ref_id FROM charges
        WHERE buyer_account_id = ? AND purpose = 'post' AND status = 'paid'
          AND ref_id IN (${placeholders})`,
      [accountId, ...ids],
    ),
    activeSubscriptionCreatorIds(accountId),
  ]);
  const timed = await getPostAccessWindows(accountId, ids);
  const likedSet = new Set(likes.map((r) => Number(r.post_id)));
  const ownedSet = new Set(owned.map((r) => Number(r.ref_id)));
  for (const [postId, expires] of timed) {
    if (Date.parse(expires) > Date.now()) ownedSet.add(postId);
    else ownedSet.delete(postId);
  }
  return posts.map((p) => {
    // The creator owns their work by definition — the detail route has always
    // said so; without it here a creator's own priced post renders locked on
    // their own profile (and withholds its thumbnail).
    const creatorSubscribed = subscribed.has(Number(p.creatorId));
    const owned =
      p.price <= 0 ||
      Number(p.creatorId) === Number(accountId) ||
      ownedSet.has(p.id) ||
      creatorSubscribed;
    return annotateCreator(p, {
      liked: likedSet.has(p.id),
      owned,
      mediaUrl: urlFor(p, owned),
      creatorSubscribed,
    });
  });
}

async function updatePostStatus(id, status) {
  await query('UPDATE posts SET status = ? WHERE id = ?', [status, Number(id)]);
  return getPost(id);
}

/**
 * Attach (or clear) the blurred teaser for one post.
 *
 * Deliberately a single-column UPDATE: upgrading an older post must never
 * rewrite its caption, price, owner, access window or circle.
 */
async function setPostPreview(id, previewKey) {
  await query('UPDATE posts SET preview_key = ? WHERE id = ?', [
    previewKey || null,
    Number(id),
  ]);
  return getPost(id);
}

async function deletePost(id) {
  const res = await query('DELETE FROM posts WHERE id = ?', [Number(id)]);
  return Number(res.affectedRows) > 0;
}

/**
 * Grant (timed) access to one post, renewing whatever remains.
 *
 * The window is measured from the *later* of now or the existing expiry, so a
 * buyer with time left who buys again extends their window instead of losing
 * hours they paid for. Always minutes; new purchases carry a window (the
 * default is 60) — every post sold today is timed, never permanent.
 */
async function grantPostAccess({ accountId, postId, chargeId = null, accessMinutes = 60 }) {
  const minutes = Math.min(1440, Math.max(1, Math.trunc(Number(accessMinutes) || 60)));
  const existing = await query(
    'SELECT expires_at FROM post_access WHERE account_id = ? AND post_id = ?',
    [Number(accountId), Number(postId)],
  );
  const currentMs = existing[0]?.expires_at ? new Date(existing[0].expires_at).getTime() : 0;
  const base = Math.max(Date.now(), Number.isFinite(currentMs) ? currentMs : 0);
  const expires = new Date(base + minutes * 60_000);
  await query(
    `INSERT INTO post_access (account_id, post_id, charge_id, expires_at)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE charge_id = VALUES(charge_id), expires_at = VALUES(expires_at)`,
    [Number(accountId), Number(postId), chargeId == null ? null : Number(chargeId), expires],
  );
  return expires;
}

/** Active access rows for one account across many posts — owned/locked flags. */
async function getPostAccessWindows(accountId, refIds) {
  if (!refIds.length) return new Map();
  const placeholders = refIds.map(() => '?').join(',');
  const rows = await query(
    `SELECT post_id, expires_at FROM post_access
      WHERE account_id = ? AND post_id IN (${placeholders})`,
    [Number(accountId), ...refIds],
  );
  const out = new Map();
  for (const row of rows) out.set(Number(row.post_id), row.expires_at);
  return out;
}

/** Fire-and-forget: a slow counter must never slow the detail response. */
function countView(id) {
  query('UPDATE posts SET views = views + 1 WHERE id = ?', [Number(id)]).catch(() => undefined);
}

async function likePost(postId, accountId, liked) {
  if (liked) {
    await query(
      'INSERT IGNORE INTO post_likes (post_id, account_id) VALUES (?, ?)',
      [Number(postId), Number(accountId)],
    );
  } else {
    await query('DELETE FROM post_likes WHERE post_id = ? AND account_id = ?', [
      Number(postId),
      Number(accountId),
    ]);
  }
  // Re-count instead of ±1: an INSERT IGNORE miss would drift the counter.
  await query('UPDATE posts SET likes_n = (SELECT COUNT(*) FROM post_likes WHERE post_id = ?) WHERE id = ?', [
    Number(postId),
    Number(postId),
  ]);
  const rows = await query('SELECT likes_n FROM posts WHERE id = ?', [Number(postId)]);
  return { liked, likes: Number(rows[0]?.likes_n) || 0 };
}

async function listComments(postId, limit = 100, { readReplica = true } = {}) {
  const rows = await (readReplica ? readQuery : query)(
    `SELECT c.*, a.avatar_key
       FROM post_comments c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.post_id = ? AND c.status = 'active'
      ORDER BY c.id ASC LIMIT ${Math.min(500, Math.max(1, Number(limit) || 100))}`,
    [Number(postId)],
  );
  return rows.map(mapComment);
}

async function insertComment({ postId, accountId, username, body }) {
  const res = await query(
    'INSERT INTO post_comments (post_id, account_id, username, body) VALUES (?, ?, ?, ?)',
    [Number(postId), Number(accountId), username, String(body).slice(0, 500)],
  );
  await query('UPDATE posts SET comments_n = comments_n + 1 WHERE id = ?', [Number(postId)]);
  const rows = await query(
    `SELECT c.*, a.avatar_key FROM post_comments c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.id = ?`,
    [res.insertId],
  );
  return mapComment(rows[0]);
}

async function setCommentStatus(id, status) {
  await query('UPDATE post_comments SET status = ? WHERE id = ?', [status, Number(id)]);
  const rows = await query('SELECT * FROM post_comments WHERE id = ?', [Number(id)]);
  return mapComment(rows[0]);
}

// ── Charges ──────────────────────────────────────────────────────────────────

async function insertCharge({
  purpose,
  refId,
  buyerId,
  buyerUsername,
  payeeId,
  payeeUsername,
  phone,
  amount,
  currency,
  commission,
  net,
  premiumDays = null,
  periodDays = null,
}) {
  const res = await query(
    `INSERT INTO charges
       (purpose, ref_id, buyer_account_id, buyer_username, payee_account_id,
        payee_username, phone, amount, currency, commission, net, premium_days, period_days)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      purpose,
      Number(refId),
      Number(buyerId),
      buyerUsername,
      Number(payeeId),
      payeeUsername,
      phone,
      num(amount),
      currency,
      num(commission),
      num(net),
      premiumDays == null ? null : Math.max(0, Math.trunc(Number(premiumDays))),
      periodDays == null ? null : Math.max(1, Math.trunc(Number(periodDays))),
    ],
  );
  return getCharge(res.insertId);
}

async function getCharge(id) {
  const rows = await query('SELECT * FROM charges WHERE id = ?', [Number(id)]);
  return mapCharge(rows[0]);
}

async function getChargeByCheckout(checkoutRequestId) {
  if (!checkoutRequestId) return null;
  const rows = await query('SELECT * FROM charges WHERE checkout_request_id = ?', [
    String(checkoutRequestId),
  ]);
  return mapCharge(rows[0]);
}

/**
 * The still-open charge for one buyer + one thing (idempotent creation).
 * `windowMinutes` bounds how old a pending row may be and still be reused —
 * an STK prompt dies after 5 minutes, so a later tap must open a new row.
 */
async function findOpenCharge({ purpose, refId, buyerId, windowMinutes = 5 } = {}) {
  const window = Math.min(60, Math.max(1, Number(windowMinutes) || 5));
  const rows = await query(
    `SELECT * FROM charges
      WHERE purpose = ? AND ref_id = ? AND buyer_account_id = ? AND status = 'pending'
        AND created_at > NOW() - INTERVAL ${window} MINUTE
      ORDER BY id DESC LIMIT 1`,
    [purpose, Number(refId), Number(buyerId)],
  );
  return mapCharge(rows[0]);
}

/** One buyer's own charges for one purpose — their receipt history. */
async function listChargesForBuyer({ purpose, buyerId, size = 10 } = {}) {
  const limit = pageSize(size, 10);
  const rows = await query(
    `SELECT * FROM charges
      WHERE purpose = ? AND buyer_account_id = ?
      ORDER BY id DESC LIMIT ${limit}`,
    [purpose, Number(buyerId)],
  );
  return rows.map(mapCharge);
}

/**
 * Has this buyer already paid for this thing? The entitlement check.
 *
 * Posts also unlock through an active creator subscription — that is the
 * subscription's whole benefit. Rooms and premium stay charge-only: a
 * subscription buys a creator's posts, not their live rooms.
 */
async function isEntitled({ purpose, refId, accountId }) {
  if (purpose === 'post') {
    // A timed purchase records a row here — once the window closes the row
    // decides, even though its charge is still 'paid'.
    const timed = await query(
      `SELECT expires_at FROM post_access
        WHERE account_id = ? AND post_id = ? LIMIT 1`,
      [Number(accountId), Number(refId)],
    );
    if (timed.length > 0) {
      return Boolean(timed[0]?.expires_at) && Date.parse(timed[0].expires_at) > Date.now();
    }
  }
  const rows = await query(
    `SELECT 1 FROM charges
      WHERE purpose = ? AND ref_id = ? AND buyer_account_id = ? AND status = 'paid'
      LIMIT 1`,
    [purpose, Number(refId), Number(accountId)],
  );
  if (rows.length > 0) return true;
  if (purpose !== 'post') return false;
  const sub = await query(
    `SELECT 1 FROM subscriptions s
       JOIN posts p ON p.account_id = s.creator_id
      WHERE p.id = ? AND s.subscriber_id = ?
        AND s.status IN ('active', 'canceled')
        AND (s.expires_at IS NULL OR s.expires_at > NOW())
      LIMIT 1`,
    [Number(refId), Number(accountId)],
  );
  return sub.length > 0;
}

/** Many refs at once — powers the feed's `owned` flag without N queries. */
async function entitledRefIds({ purpose, accountId, refIds }) {
  if (!refIds.length) return new Set();
  const placeholders = refIds.map(() => '?').join(',');
  const rows = await query(
    `SELECT ref_id FROM charges
      WHERE purpose = ? AND buyer_account_id = ? AND status = 'paid' AND ref_id IN (${placeholders})`,
    [purpose, Number(accountId), ...refIds],
  );
  const owned = new Set(rows.map((r) => Number(r.ref_id)));
  if (purpose !== 'post') return owned;
  // Timed purchases written after the access-window feature landed: an
  // expired row revokes its charge; a live row unions in.
  const timed = await getPostAccessWindows(accountId, refIds);
  for (const [postId, expires] of timed) {
    if (Date.parse(expires) > Date.now()) owned.add(postId);
    else owned.delete(postId);
  }
  return owned;
}

/**
 * Flip a charge to `paid` — exactly once.
 *
 * The WHERE clause on `status = 'pending'` is the whole point: a retried
 * M-PESA callback, a manual admin approval racing it, or a status poll all
 * collapse into "the first one wins, everyone else sees affectedRows 0".
 *
 * @returns {Promise<boolean>} true when THIS call performed the settlement
 */
async function markChargePaid(id, { receipt = null, resultCode = 0, resultDesc = null, note = null } = {}) {
  const res = await query(
    `UPDATE charges
        SET status = 'paid', mpesa_receipt = COALESCE(?, mpesa_receipt),
            result_code = ?, result_desc = COALESCE(?, result_desc),
            note = COALESCE(?, note),
            paid_at = NOW()
      WHERE id = ? AND status = 'pending'`,
    [receipt, Number(resultCode) || 0, resultDesc, note, Number(id)],
  );
  return Number(res.affectedRows) > 0;
}

async function markChargeFailed(id, { resultCode = null, resultDesc = null, note = null } = {}) {
  const res = await query(
    `UPDATE charges
        SET status = 'failed', result_code = ?, result_desc = COALESCE(?, result_desc),
            note = COALESCE(?, note)
      WHERE id = ? AND status = 'pending'`,
    [resultCode == null ? null : Number(resultCode), resultDesc, note, Number(id)],
  );
  return Number(res.affectedRows) > 0;
}

/** Pending charges older than the STK lifetime are dead — swept lazily. */
async function expireStaleCharges() {
  const res = await query(
    `UPDATE charges SET status = 'expired', result_desc = 'Request timed out'
      WHERE status = 'pending' AND checkout_request_id IS NOT NULL
        AND created_at < NOW() - INTERVAL 5 MINUTE`,
  );
  return Number(res.affectedRows) || 0;
}

async function listCharges({ status = '', purpose = '', page = 1, size = 25, q = '' } = {}) {
  const limit = pageSize(size, 25);
  const offset = (pageNumber(page) - 1) * limit;
  const where = [];
  const params = [];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (purpose) {
    where.push('purpose = ?');
    params.push(purpose);
  }
  if (q) {
    where.push('(buyer_username LIKE ? OR payee_username LIKE ? OR phone LIKE ?)');
    const like = `%${String(q).replace(/[%_]/g, (m) => `\\${m}`)}%`;
    params.push(like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [countRows] = await query(`SELECT COUNT(*) AS total FROM charges ${whereSql}`, params);
  const rows = await query(
    `SELECT * FROM charges ${whereSql} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    items: rows.map(mapCharge),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

async function chargeSummary({ days = 30 } = {}) {
  const [totals] = await query(
    `SELECT
        COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN amount END), 0) AS paid_gross,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN commission END), 0) AS paid_commission,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN net END), 0) AS paid_net,
        SUM(status = 'pending') AS pending,
        SUM(status = 'paid') AS paid,
        SUM(status = 'failed') AS failed,
        SUM(status = 'expired') AS expired
      FROM charges`,
  );
  const byDay = await query(
    `SELECT DATE(paid_at) AS day, COUNT(*) AS count,
            COALESCE(SUM(amount), 0) AS gross,
            COALESCE(SUM(commission), 0) AS commission
       FROM charges
      WHERE status = 'paid' AND paid_at >= NOW() - INTERVAL ${Math.max(1, Number(days) || 30)} DAY
      GROUP BY DATE(paid_at)
      ORDER BY day ASC`,
  );
  return {
    count: Number(totals?.count) || 0,
    gross: num(totals?.paid_gross),
    commission: num(totals?.paid_commission),
    net: num(totals?.paid_net),
    pending: Number(totals?.pending) || 0,
    paid: Number(totals?.paid) || 0,
    failed: Number(totals?.failed) || 0,
    expired: Number(totals?.expired) || 0,
    byDay: byDay.map((r) => ({
      day: typeof r.day === 'string' ? r.day.slice(0, 10) : iso(r.day)?.slice(0, 10),
      count: Number(r.count) || 0,
      gross: num(r.gross),
      commission: num(r.commission),
    })),
  };
}

// ── Follows + creator subscriptions ──────────────────────────────────────────

function mapCreatorSub(row) {
  return {
    enabled: Boolean(row?.enabled),
    price: row ? num(row.price) : 0,
    currency: row?.currency || 'KES',
    periodDays: row ? Number(row.period_days) || 30 : 30,
    perk: row?.perk || '',
  };
}

function mapSubscription(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    subscriberId: Number(row.subscriber_id),
    creatorId: Number(row.creator_id),
    status: row.status,
    price: num(row.price),
    currency: row.currency || 'KES',
    periodDays: Number(row.period_days) || 30,
    chargeId: row.charge_id == null ? null : Number(row.charge_id),
    startedAt: iso(row.started_at),
    expiresAt: iso(row.expires_at),
    canceledAt: iso(row.canceled_at),
  };
}

/** The creator's offer — defaults to "subscriptions off" when never set. */
async function getCreatorSub(accountId) {
  const rows = await query('SELECT * FROM creator_subs WHERE account_id = ? LIMIT 1', [
    Number(accountId),
  ]);
  return mapCreatorSub(rows[0]);
}

async function putCreatorSub(accountId, patch = {}) {
  const current = await getCreatorSub(accountId);
  const enabled = patch.enabled === undefined ? current.enabled : Boolean(patch.enabled);
  const price = patch.price === undefined ? current.price : Math.max(0, num(patch.price));
  const currency = String(patch.currency || current.currency || 'KES').slice(0, 3).toUpperCase();
  const periodDays =
    patch.periodDays === undefined
      ? current.periodDays
      : Math.min(365, Math.max(1, Math.trunc(Number(patch.periodDays) || 30)));
  const perk =
    patch.perk === undefined ? current.perk : String(patch.perk || '').trim().slice(0, 160);
  await query(
    `INSERT INTO creator_subs (account_id, enabled, price, currency, period_days, perk)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       enabled = VALUES(enabled), price = VALUES(price), currency = VALUES(currency),
       period_days = VALUES(period_days), perk = VALUES(perk)`,
    [Number(accountId), enabled ? 1 : 0, price, currency, periodDays, perk],
  );
  return getCreatorSub(accountId);
}

/** One subscriber/creator pair — the row survives renewal and cancellation. */
async function getSubscription(subscriberId, creatorId) {
  const rows = await query(
    'SELECT * FROM subscriptions WHERE subscriber_id = ? AND creator_id = ? LIMIT 1',
    [Number(subscriberId), Number(creatorId)],
  );
  return mapSubscription(rows[0]);
}

/** Creator ids this account currently subscribes to (feed entitlement). */
async function activeSubscriptionCreatorIds(accountId) {
  const rows = await query(
    `SELECT creator_id FROM subscriptions
      WHERE subscriber_id = ? AND status IN ('active', 'canceled')
        AND (expires_at IS NULL OR expires_at > NOW())`,
    [Number(accountId)],
  );
  return new Set(rows.map((r) => Number(r.creator_id)));
}

/**
 * Create or renew a subscription.
 *
 * A renewal extends from whichever is later — now or the current expiry — so
 * paying early never burns the remaining days. `charge_id` points at the
 * receipt for a paid period (null for a free subscription).
 */
async function activateSubscription({
  subscriberId,
  creatorId,
  chargeId = null,
  price = 0,
  currency = 'KES',
  periodDays = 30,
}) {
  const period = Math.min(365, Math.max(1, Math.trunc(Number(periodDays) || 30)));
  await query(
    `INSERT INTO subscriptions
       (subscriber_id, creator_id, status, price, currency, period_days, charge_id, started_at, expires_at)
     VALUES (?, ?, 'active', ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ${period} DAY))
     ON DUPLICATE KEY UPDATE
       status = 'active',
       price = VALUES(price),
       currency = VALUES(currency),
       period_days = VALUES(period_days),
       charge_id = VALUES(charge_id),
       started_at = IF(status = 'active' AND expires_at IS NOT NULL AND expires_at > NOW(), started_at, NOW()),
       expires_at = DATE_ADD(GREATEST(NOW(), COALESCE(expires_at, NOW())), INTERVAL ${period} DAY),
       canceled_at = NULL`,
    [
      Number(subscriberId),
      Number(creatorId),
      num(price),
      currency,
      period,
      chargeId == null ? null : Number(chargeId),
    ],
  );
  return getSubscription(subscriberId, creatorId);
}

/** Cancel renewal; access stays until `expires_at` (the entitlement query). */
async function cancelSubscription(subscriberId, creatorId) {
  await query(
    `UPDATE subscriptions
        SET status = 'canceled', canceled_at = NOW()
      WHERE subscriber_id = ? AND creator_id = ? AND status = 'active'`,
    [Number(subscriberId), Number(creatorId)],
  );
  return getSubscription(subscriberId, creatorId);
}

/** Follow/unfollow is idempotent — double taps cannot create duplicates. */
async function followCreator(followerId, creatorId, follow = true) {
  if (follow) {
    await query('INSERT IGNORE INTO follows (follower_id, creator_id) VALUES (?, ?)', [
      Number(followerId),
      Number(creatorId),
    ]);
  } else {
    await query('DELETE FROM follows WHERE follower_id = ? AND creator_id = ?', [
      Number(followerId),
      Number(creatorId),
    ]);
  }
  const rows = await query('SELECT COUNT(*) AS n FROM follows WHERE creator_id = ?', [
    Number(creatorId),
  ]);
  return { following: Boolean(follow), followers: Number(rows[0]?.n) || 0 };
}

/** Public creator card: profile, audience counts, offer and this viewer's state. */
async function getCreator(creatorId, viewerId = null, { readReplica = false } = {}) {
  const id = Number(creatorId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const rows = await (readReplica ? readQuery : query)(
    `SELECT a.id, a.username, a.country, a.created_at, a.banned_at,
            a.avatar_key, a.banner_key,
            (SELECT COUNT(*) FROM follows f WHERE f.creator_id = a.id) AS followers,
            (SELECT COUNT(*) FROM follows f WHERE f.follower_id = a.id) AS following,
            (SELECT COUNT(*) FROM posts p WHERE p.account_id = a.id AND p.status = 'active') AS posts,
            (SELECT COUNT(*) FROM subscriptions s
              WHERE s.creator_id = a.id AND s.status IN ('active', 'canceled')
                AND (s.expires_at IS NULL OR s.expires_at > NOW())) AS subscribers
       FROM accounts a
      WHERE a.id = ?
      LIMIT 1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;

  const [offer, followingRows, subscription] = await Promise.all([
    getCreatorSub(id),
    viewerId
      ? query('SELECT 1 FROM follows WHERE follower_id = ? AND creator_id = ? LIMIT 1', [
          Number(viewerId),
          id,
        ])
      : Promise.resolve([]),
    viewerId ? getSubscription(viewerId, id) : Promise.resolve(null),
  ]);
  const active =
    Boolean(subscription) &&
    ['active', 'canceled'].includes(subscription.status) &&
    (!subscription.expiresAt || Date.parse(subscription.expiresAt) > Date.now());

  return {
    id: Number(row.id),
    username: row.username,
    country: row.country || '',
    banned: Boolean(row.banned_at),
    // Public photos, same URLs the account surface uses — a creator card in
    // the feed and the creator page must render the same face.
    avatarUrl: row.avatar_key ? photoUrl(row.username, 'avatar') : null,
    bannerUrl: row.banner_key ? photoUrl(row.username, 'banner') : null,
    createdAt: iso(row.created_at),
    followers: Number(row.followers) || 0,
    following: Number(row.following) || 0,
    posts: Number(row.posts) || 0,
    subscribers: Number(row.subscribers) || 0,
    subscription: offer,
    viewer: {
      isSelf: Number(viewerId) === id,
      following: followingRows.length > 0,
      subscribed: active,
      subscription,
    },
  };
}

// ── Wallets ──────────────────────────────────────────────────────────────────

/** Create-on-read: every account gets a wallet the first time anyone asks. */
async function getWallet(accountId) {
  const id = Number(accountId);
  if (!id) return null;
  await query('INSERT IGNORE INTO wallets (account_id) VALUES (?)', [id]);
  const rows = await query(
    `SELECT w.*, a.username AS username,
            (SELECT COALESCE(SUM(-e.amount), 0) FROM wallet_entries e
              WHERE e.account_id = w.account_id AND e.kind = 'withdrawal' AND e.status = 'approved') AS paid_out,
            (SELECT COALESCE(SUM(-e.amount), 0) FROM wallet_entries e
              WHERE e.account_id = w.account_id AND e.kind = 'withdrawal' AND e.status = 'pending') AS pending_out
       FROM wallets w LEFT JOIN accounts a ON a.id = w.account_id
      WHERE w.account_id = ?`,
    [id],
  );
  return mapWallet(rows[0]);
}

async function listWallets({ page = 1, size = 25, q = '' } = {}) {
  const limit = pageSize(size, 25);
  const offset = (pageNumber(page) - 1) * limit;
  const where = q ? 'WHERE a.username LIKE ?' : '';
  const params = q ? [`%${String(q).replace(/[%_]/g, (m) => `\\${m}`)}%`] : [];
  const [countRows] = await query(
    `SELECT COUNT(*) AS total FROM wallets w LEFT JOIN accounts a ON a.id = w.account_id ${where}`,
    params,
  );
  const rows = await query(
    `SELECT w.*, a.username AS username,
            (SELECT COALESCE(SUM(-e.amount), 0) FROM wallet_entries e
              WHERE e.account_id = w.account_id AND e.kind = 'withdrawal' AND e.status = 'approved') AS paid_out,
            (SELECT COALESCE(SUM(-e.amount), 0) FROM wallet_entries e
              WHERE e.account_id = w.account_id AND e.kind = 'withdrawal' AND e.status = 'pending') AS pending_out
       FROM wallets w LEFT JOIN accounts a ON a.id = w.account_id
       ${where}
      ORDER BY w.balance DESC, w.account_id ASC
      LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    items: rows.map(mapWallet),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

/**
 * Credit a wallet and append the ledger row in one round-trip-safe sequence.
 * The INSERT IGNORE on `wallets` makes "first sale of the account" and
 * "n-th sale" take the same path.
 */
async function creditWallet(accountId, amount, { kind = 'sale', chargeId = null, memo = null } = {}) {
  const id = Number(accountId);
  const value = num(amount);
  if (!id || value <= 0) return null;
  await query('INSERT IGNORE INTO wallets (account_id) VALUES (?)', [id]);
  await query('UPDATE wallets SET balance = balance + ?, lifetime_in = lifetime_in + ? WHERE account_id = ?', [
    value,
    value,
    id,
  ]);
  const res = await query(
    'INSERT INTO wallet_entries (account_id, amount, kind, status, charge_id, memo) VALUES (?, ?, ?, ?, ?, ?)',
    [id, value, kind, 'posted', chargeId ? Number(chargeId) : null, memo ? String(memo).slice(0, 160) : null],
  );
  const entryRows = await query('SELECT * FROM wallet_entries WHERE id = ?', [res.insertId]);
  return { wallet: await getWallet(id), entry: mapEntry(entryRows[0]) };
}

/**
 * Reserve a payout: `balance >= amount` is part of the UPDATE's WHERE, so two
 * simultaneous withdrawal requests cannot both succeed against one balance.
 *
 * @returns {Promise<object|null>} the ledger row, or null when short of funds
 */
async function reserveWithdrawal(accountId, amount, { phone = '', memo = null, providerRef = null } = {}) {
  const id = Number(accountId);
  const value = num(amount);
  if (!id || value <= 0) return null;
  // Balance check, reservation, and ledger row are one transaction: a failure
  // between them can neither strand money nor leave an untracked payout.
  return mariaStore.withTransaction(async (conn) => {
    await conn.query('INSERT IGNORE INTO wallets (account_id) VALUES (?)', [id]);
    const [res] = await conn.query(
      `UPDATE wallets SET balance = balance - ?, lifetime_out = lifetime_out + ?
        WHERE account_id = ? AND balance >= ?`,
      [value, value, id, value],
    );
    if (Number(res.affectedRows) === 0) return null;
    const [entry] = await conn.query(
      `INSERT INTO wallet_entries (account_id, amount, kind, status, memo, phone, provider_ref)
       VALUES (?, ?, 'withdrawal', 'pending', ?, ?, ?)`,
      [
        id,
        -value,
        (memo || `Payout to ${phone}`).slice(0, 160),
        phone ? String(phone).slice(0, 24) : null,
        providerRef ? String(providerRef).slice(0, 80) : null,
      ],
    );
    const [rows] = await conn.query('SELECT * FROM wallet_entries WHERE id = ?', [entry.insertId]);
    return mapEntry(rows[0]);
  });
}

async function getWalletEntry(id) {
  const rows = await query('SELECT * FROM wallet_entries WHERE id = ?', [Number(id)]);
  return mapEntry(rows[0]);
}

async function listWalletEntries({ accountId = null, status = '', page = 1, size = 25 } = {}) {
  const limit = pageSize(size, 25);
  const offset = (pageNumber(page) - 1) * limit;
  const where = [];
  const params = [];
  if (accountId) {
    where.push('e.account_id = ?');
    params.push(Number(accountId));
  }
  if (status) {
    where.push('e.status = ?');
    params.push(status);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [countRows] = await query(
    `SELECT COUNT(*) AS total FROM wallet_entries e ${whereSql}`,
    params,
  );
  const rows = await query(
    `SELECT e.*, a.username AS username
       FROM wallet_entries e LEFT JOIN accounts a ON a.id = e.account_id
       ${whereSql}
      ORDER BY e.id DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    items: rows.map((row) => ({ ...mapEntry(row), username: row.username || '' })),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

/**
 * Resolve a pending withdrawal:
 *   • `approved` keeps the reservation (the money reached the phone),
 *   • `rejected` / `failed` hands it back to the balance.
 *
 * Meta fields let the B2C callback record the Safaricom receipt and the
 * result description on the same row. The UPDATE is guarded by
 * `status = 'pending'`, so a callback racing an admin click cannot refund or
 * double-pay the same reservation.
 *
 * @returns {Promise<object|null>} the updated row, or null when it was not
 *          pending (double-click / duplicate callback safe)
 */
async function settleWithdrawal(id, status, meta = {}) {
  // One transaction: lock the pending row, write the final status, then
  // refund if it was not paid. A duplicate callback waits on the row lock and
  // then sees `status != 'pending'`, so it can never refund twice or pay twice.
  return mariaStore.withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT * FROM wallet_entries WHERE id = ? AND status = 'pending' FOR UPDATE`,
      [Number(id)],
    );
    const entry = rows[0];
    if (!entry) return null;
    const receipt = meta.receipt ? String(meta.receipt).slice(0, 32) : entry.receipt;
    const resultCode =
      meta.resultCode == null ? entry.result_code : String(meta.resultCode).slice(0, 16);
    const resultDesc = meta.description
      ? String(meta.description).slice(0, 160)
      : entry.result_desc;
    const conversation = meta.conversationId
      ? String(meta.conversationId).slice(0, 80)
      : entry.provider_conversation;
    const memo = meta.memo ? String(meta.memo).slice(0, 160) : entry.memo;
    await conn.query(
      `UPDATE wallet_entries
          SET status = ?, memo = ?, receipt = ?, result_code = ?, result_desc = ?, provider_conversation = ?
        WHERE id = ? AND status = 'pending'`,
      [status, memo, receipt, resultCode, resultDesc, conversation, Number(id)],
    );
    if (status !== 'approved') {
      await conn.query(
        'UPDATE wallets SET balance = balance + ?, lifetime_out = lifetime_out - ? WHERE account_id = ?',
        [Math.abs(num(entry.amount)), Math.abs(num(entry.amount)), Number(entry.account_id)],
      );
    }
    const [after] = await conn.query('SELECT * FROM wallet_entries WHERE id = ?', [Number(id)]);
    return mapEntry(after[0]);
  });
}

/** Find the reservation a B2C callback refers to. */
async function getWithdrawalByProviderRef(ref) {
  if (!ref) return null;
  const rows = await query('SELECT * FROM wallet_entries WHERE provider_ref = ? LIMIT 1', [
    String(ref).slice(0, 80),
  ]);
  return mapEntry(rows[0]);
}

/**
 * Claim a pending payout with its OriginatorConversationID before sending.
 * The `provider_ref IS NULL` guard makes two racing admin clicks resolve to
 * one sender; the loser re-reads the row and sees the winner's reference.
 *
 * @returns {Promise<boolean>} true when this call wrote the reference
 */
async function setWithdrawalProviderRef(id, ref) {
  if (!ref) return false;
  const res = await query(
    `UPDATE wallet_entries SET provider_ref = ?
      WHERE id = ? AND status = 'pending' AND provider_ref IS NULL`,
    [String(ref).slice(0, 80), Number(id)],
  );
  return Number(res.affectedRows) > 0;
}

/** Release a claim after a definite B2C refusal, so a retry can send. */
async function clearWithdrawalProviderRef(id) {
  await query(
    `UPDATE wallet_entries SET provider_ref = NULL WHERE id = ? AND status = 'pending'`,
    [Number(id)],
  );
}

/** Record Daraja's ConversationID once the B2C request has been accepted. */
async function markWithdrawalSent(id, { conversationId = '', memo = null } = {}) {
  await query(
    `UPDATE wallet_entries
        SET provider_conversation = ?, memo = COALESCE(?, memo)
      WHERE id = ? AND status = 'pending'`,
    [
      conversationId ? String(conversationId).slice(0, 80) : null,
      memo ? String(memo).slice(0, 160) : null,
      Number(id),
    ],
  );
  return getWalletEntry(id);
}

/** Signed adjustment from the dashboard (positive = credit, negative = debit). */
async function adjustWallet(accountId, amount, memo) {
  const id = Number(accountId);
  const value = num(amount);
  if (!id || !value) throw Object.assign(new Error('amount required'), { code: 'VALIDATION' });
  await query('INSERT IGNORE INTO wallets (account_id) VALUES (?)', [id]);
  if (value < 0) {
    const res = await query(
      'UPDATE wallets SET balance = balance + ? WHERE account_id = ? AND balance >= ?',
      [value, id, -value],
    );
    if (Number(res.affectedRows) === 0) {
      throw Object.assign(new Error('Adjustment exceeds the wallet balance.'), {
        code: 'INSUFFICIENT',
      });
    }
  } else {
    await query('UPDATE wallets SET balance = balance + ?, lifetime_in = lifetime_in + ? WHERE account_id = ?', [
      value,
      value,
      id,
    ]);
  }
  await query(
    'INSERT INTO wallet_entries (account_id, amount, kind, status, memo) VALUES (?, ?, ?, ?, ?)',
    [id, value, 'adjustment', 'posted', String(memo || 'Admin adjustment').slice(0, 160)],
  );
  return getWallet(id);
}

async function walletStats() {
  const [row] = await query(
    `SELECT COALESCE(SUM(balance), 0) AS held,
            COALESCE(SUM(lifetime_in), 0) AS earned,
            COUNT(*) AS wallets
       FROM wallets`,
  );
  const [pending] = await query(
    `SELECT COUNT(*) AS count, COALESCE(SUM(-amount), 0) AS amount
       FROM wallet_entries WHERE kind = 'withdrawal' AND status = 'pending'`,
  );
  // Only approved withdrawals have actually left the owner's M-PESA. A
  // pending reservation is still cash in hand, even though it is already
  // deducted from the creator's spendable wallet balance.
  const [paid] = await query(
    `SELECT COALESCE(SUM(-amount), 0) AS amount
       FROM wallet_entries WHERE kind = 'withdrawal' AND status = 'approved'`,
  );
  return {
    held: num(row?.held),
    earned: num(row?.earned),
    paidOut: num(paid?.amount),
    wallets: Number(row?.wallets) || 0,
    pendingPayouts: Number(pending?.count) || 0,
    pendingAmount: num(pending?.amount),
  };
}

// ── Friend circles ───────────────────────────────────────────────────────────

function mapCircle(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description || '',
    ownerId: Number(row.owner_account_id),
    ownerName: row.owner_username,
    inviteCode: row.invite_code,
    members: Number(row.members) || 0,
    createdAt: iso(row.created_at),
  };
}

function mapCircleMember(row) {
  if (!row) return null;
  return {
    accountId: Number(row.account_id),
    username: row.username,
    role: row.role,
    joinedAt: iso(row.joined_at),
  };
}

const randomInvite = () => `c${crypto.randomBytes(5).toString('hex')}`;

async function insertCircle({ ownerId, ownerName, name, description = '' }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await query(
        `INSERT INTO circles (name, description, owner_account_id, owner_username, invite_code)
         VALUES (?, ?, ?, ?, ?)`,
        [
          String(name).slice(0, 60),
          String(description || '').slice(0, 200),
          Number(ownerId),
          ownerName,
          randomInvite(),
        ],
      );
      await addCircleMember({
        circleId: res.insertId,
        accountId: ownerId,
        username: ownerName,
        role: 'owner',
      });
      return getCircle(res.insertId);
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
  }
  throw new Error('could not allocate a circle invite code');
}

async function getCircle(id) {
  const rows = await query(
    `SELECT c.*, (SELECT COUNT(*) FROM circle_members m WHERE m.circle_id = c.id) AS members
       FROM circles c WHERE c.id = ? LIMIT 1`,
    [Number(id)],
  );
  return mapCircle(rows[0]);
}

async function getCircleByInvite(code) {
  const rows = await query('SELECT id FROM circles WHERE invite_code = ? LIMIT 1', [
    String(code || '').trim(),
  ]);
  return rows[0] ? getCircle(rows[0].id) : null;
}

async function listCirclesForAccount(accountId) {
  const rows = await query(
    `SELECT c.*, (SELECT COUNT(*) FROM circle_members m2 WHERE m2.circle_id = c.id) AS members,
            m.role AS my_role
       FROM circle_members m
       JOIN circles c ON c.id = m.circle_id
      WHERE m.account_id = ?
      ORDER BY c.id DESC`,
    [Number(accountId)],
  );
  return rows.map((row) => ({ ...mapCircle(row), myRole: row.my_role }));
}

async function listCircleMembers(circleId) {
  const rows = await query(
    `SELECT * FROM circle_members WHERE circle_id = ? ORDER BY role = 'owner' DESC, joined_at ASC`,
    [Number(circleId)],
  );
  return rows.map(mapCircleMember);
}

async function addCircleMember({ circleId, accountId, username, role = 'member' }) {
  await query(
    `INSERT INTO circle_members (circle_id, account_id, username, role)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE username = VALUES(username)`,
    [Number(circleId), Number(accountId), username, role === 'owner' ? 'owner' : 'member'],
  );
  return listCircleMembers(circleId);
}

async function removeCircleMember(circleId, accountId) {
  const res = await query('DELETE FROM circle_members WHERE circle_id = ? AND account_id = ?', [
    Number(circleId),
    Number(accountId),
  ]);
  return Number(res.affectedRows) > 0;
}

async function isCircleMember(circleId, accountId) {
  if (!circleId || !accountId) return false;
  const rows = await query(
    'SELECT 1 FROM circle_members WHERE circle_id = ? AND account_id = ? LIMIT 1',
    [Number(circleId), Number(accountId)],
  );
  return rows.length > 0;
}

async function circleStats() {
  const [row] = await query('SELECT COUNT(*) AS total FROM circles');
  return { total: Number(row?.total) || 0 };
}

// ── Paid 1:1 bookings ────────────────────────────────────────────────────────

function mapBookingOffer(row) {
  return {
    enabled: Boolean(row?.enabled),
    price: row ? num(row.price) : 0,
    currency: row?.currency || 'KES',
    blurb: row?.blurb || '',
    contact: row?.contact || '',
  };
}

function mapBooking(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    sellerId: Number(row.seller_account_id),
    sellerName: row.seller_username,
    buyerId: Number(row.buyer_account_id),
    buyerName: row.buyer_username,
    price: num(row.price),
    currency: row.currency || 'KES',
    note: row.note || '',
    status: row.status,
    chargeId: row.charge_id == null ? null : Number(row.charge_id),
    roomSlug: row.room_slug || null,
    /** Only populated on the participant-only detail/list query. */
    sellerContact: row.seller_contact || null,
    buyerPhone: row.buyer_phone || null,
    chargeStatus: row.charge_status || null,
    createdAt: iso(row.created_at),
    paidAt: iso(row.paid_at),
    completedAt: iso(row.completed_at),
  };
}

async function getBookingOffer(accountId) {
  const rows = await query('SELECT * FROM booking_offers WHERE account_id = ? LIMIT 1', [
    Number(accountId),
  ]);
  return mapBookingOffer(rows[0]);
}

async function putBookingOffer(accountId, patch = {}) {
  const current = await getBookingOffer(accountId);
  const enabled = patch.enabled === undefined ? current.enabled : Boolean(patch.enabled);
  const price = patch.price === undefined ? current.price : Math.max(0, num(patch.price));
  const currency = String(patch.currency || current.currency || 'KES').slice(0, 3).toUpperCase();
  const blurb =
    patch.blurb === undefined ? current.blurb : String(patch.blurb || '').trim().slice(0, 200);
  const contact =
    patch.contact === undefined ? current.contact : String(patch.contact || '').trim().slice(0, 120);
  await query(
    `INSERT INTO booking_offers (account_id, enabled, price, currency, blurb, contact)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       enabled = VALUES(enabled), price = VALUES(price), currency = VALUES(currency),
       blurb = VALUES(blurb), contact = VALUES(contact)`,
    [Number(accountId), enabled ? 1 : 0, price, currency, blurb, contact],
  );
  return getBookingOffer(accountId);
}

const BOOKING_SELECT = `
  SELECT b.*, o.contact AS seller_contact, c.phone AS buyer_phone, c.status AS charge_status
    FROM bookings b
    LEFT JOIN booking_offers o ON o.account_id = b.seller_account_id
    LEFT JOIN charges c ON c.id = b.charge_id
`;

async function insertBooking({
  sellerId,
  sellerUsername,
  buyerId,
  buyerUsername,
  price,
  currency = 'KES',
  note = '',
}) {
  const res = await query(
    `INSERT INTO bookings
       (seller_account_id, seller_username, buyer_account_id, buyer_username, price, currency, note)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(sellerId),
      sellerUsername,
      Number(buyerId),
      buyerUsername,
      Math.max(0, num(price)),
      currency,
      String(note || '').slice(0, 200),
    ],
  );
  return getBooking(res.insertId);
}

async function getBooking(id) {
  const rows = await query(`${BOOKING_SELECT} WHERE b.id = ? LIMIT 1`, [Number(id)]);
  return mapBooking(rows[0]);
}

async function listBookingsForAccount(accountId, { role = 'all', page = 1, size = 20 } = {}) {
  const limit = pageSize(size);
  const offset = (pageNumber(page) - 1) * limit;
  const where = [];
  const params = [];
  if (role === 'seller') {
    where.push('b.seller_account_id = ?');
    params.push(Number(accountId));
  } else if (role === 'buyer') {
    where.push('b.buyer_account_id = ?');
    params.push(Number(accountId));
  } else {
    where.push('(b.seller_account_id = ? OR b.buyer_account_id = ?)');
    params.push(Number(accountId), Number(accountId));
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const [countRows] = await query(`SELECT COUNT(*) AS total FROM bookings b ${whereSql}`, params);
  const rows = await query(
    `${BOOKING_SELECT} ${whereSql} ORDER BY b.id DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    items: rows.map(mapBooking),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

/** Dashboard lens: every circle, with its member count. */
async function listAllCircles({ page = 1, size = 25 } = {}) {
  const limit = pageSize(size, 25);
  const offset = (pageNumber(page) - 1) * limit;
  const [countRows] = await query('SELECT COUNT(*) AS total FROM circles');
  const rows = await query(
    `SELECT c.*, (SELECT COUNT(*) FROM circle_members m WHERE m.circle_id = c.id) AS members
       FROM circles c ORDER BY c.id DESC LIMIT ${limit} OFFSET ${offset}`,
  );
  return {
    items: rows.map(mapCircle),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

/** Dashboard lens: every booking, with its receipt and contact state. */
async function listAllBookings({ status = '', page = 1, size = 25 } = {}) {
  const limit = pageSize(size, 25);
  const offset = (pageNumber(page) - 1) * limit;
  const where = status ? 'WHERE b.status = ?' : '';
  const params = status ? [status] : [];
  const [countRows] = await query(`SELECT COUNT(*) AS total FROM bookings b ${where}`, params);
  const rows = await query(
    `${BOOKING_SELECT} ${where} ORDER BY b.id DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    items: rows.map(mapBooking),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

async function setBookingCharge(id, chargeId) {
  await query('UPDATE bookings SET charge_id = ? WHERE id = ?', [Number(chargeId), Number(id)]);
}

/** Winner-only: pending → paid, exactly once. */
async function markBookingPaid(id, { chargeId = null } = {}) {
  const res = await query(
    `UPDATE bookings
        SET status = 'paid', paid_at = NOW(), charge_id = COALESCE(?, charge_id)
      WHERE id = ? AND status = 'pending'`,
    [chargeId == null ? null : Number(chargeId), Number(id)],
  );
  return Number(res.affectedRows) > 0;
}

async function setBookingRoom(id, slug) {
  await query('UPDATE bookings SET room_slug = ? WHERE id = ?', [slug, Number(id)]);
}

async function completeBooking(id) {
  await query(
    `UPDATE bookings SET status = 'completed', completed_at = NOW()
      WHERE id = ? AND status = 'paid'`,
    [Number(id)],
  );
  return getBooking(id);
}

async function cancelBooking(id, accountId) {
  const res = await query(
    `UPDATE bookings SET status = 'cancelled'
      WHERE id = ? AND buyer_account_id = ? AND status = 'pending'`,
    [Number(id), Number(accountId)],
  );
  return Number(res.affectedRows) > 0;
}

async function bookingStats() {
  const [row] = await query(
    `SELECT COUNT(*) AS total,
            SUM(status = 'pending') AS pending,
            SUM(status = 'paid') AS paid,
            SUM(status = 'completed') AS completed,
            COALESCE(SUM(CASE WHEN status IN ('paid','completed') THEN price END), 0) AS gross
       FROM bookings`,
  );
  return {
    total: Number(row?.total) || 0,
    pending: Number(row?.pending) || 0,
    paid: Number(row?.paid) || 0,
    completed: Number(row?.completed) || 0,
    gross: num(row?.gross),
  };
}

// ── Rooms ────────────────────────────────────────────────────────────────────

const randomSlug = () => `r${crypto.randomBytes(4).toString('hex')}`;

async function insertRoom({
  title,
  kind = 'group',
  hostId,
  hostUsername,
  price = 0,
  currency = 'KES',
  isAdult = false,
  maxParticipants = 6,
  circleId = null,
  bookingId = null,
}) {
  // A short unique slug keeps join URLs copyable; retry on the (rare) collision.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const slug = randomSlug();
    try {
      const res = await query(
        `INSERT INTO rooms
           (slug, title, kind, host_account_id, host_username, price, currency, is_adult,
            max_participants, circle_id, booking_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          slug,
          String(title).slice(0, 80),
          kind === 'conference' ? 'conference' : 'group',
          Number(hostId),
          hostUsername,
          Math.max(0, num(price)),
          currency,
          isAdult ? 1 : 0,
          Math.min(12, Math.max(2, Number(maxParticipants) || 6)),
          circleId == null ? null : Number(circleId),
          bookingId == null ? null : Number(bookingId),
        ],
      );
      return getRoomById(res.insertId);
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
  }
  throw new Error('could not allocate a room link');
}

async function getRoomById(id) {
  const rows = await query('SELECT * FROM rooms WHERE id = ?', [Number(id)]);
  return mapRoom(rows[0]);
}

async function getRoomBySlug(slug) {
  const rows = await query('SELECT * FROM rooms WHERE slug = ?', [String(slug)]);
  return mapRoom(rows[0]);
}

async function listRooms({
  kind = '',
  status = 'live',
  adult = null,
  circleId = null,
  bookingId = null,
  includePrivate = false,
  page = 1,
  size = 50,
} = {}) {
  const limit = pageSize(size, 50);
  const offset = (pageNumber(page) - 1) * limit;
  const where = [];
  const params = [];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  if (circleId) {
    where.push('circle_id = ?');
    params.push(Number(circleId));
  } else if (bookingId) {
    where.push('booking_id = ?');
    params.push(Number(bookingId));
  } else if (!includePrivate) {
    // The public Live tab only lists public rooms.
    where.push('circle_id IS NULL AND booking_id IS NULL');
  }
  if (adult === false) where.push('is_adult = 0');
  if (adult === true) where.push('is_adult = 1');
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [countRows] = await query(`SELECT COUNT(*) AS total FROM rooms ${whereSql}`, params);
  const rows = await query(
    `SELECT * FROM rooms ${whereSql} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return {
    items: rows.map(mapRoom),
    total: Number(countRows?.total) || 0,
    page: pageNumber(page),
    size: limit,
  };
}

async function setRoomStatus(id, status) {
  await query('UPDATE rooms SET status = ?, ended_at = IF(? = \'ended\', NOW(), ended_at) WHERE id = ?', [
    status,
    status,
    Number(id),
  ]);
  return getRoomById(id);
}

async function roomStats() {
  const [row] = await query(
    `SELECT SUM(status = 'live') AS live, COUNT(*) AS total FROM rooms`,
  );
  return { live: Number(row?.live) || 0, total: Number(row?.total) || 0 };
}

module.exports = {
  // posts
  insertPost,
  grantPostAccess,
  getPostAccessWindows,
  getPost,
  listPosts,
  decorateForViewer,
  updatePostStatus,
  setPostPreview,
  deletePost,
  countView,
  likePost,
  listComments,
  insertComment,
  setCommentStatus,
  // charges
  insertCharge,
  getCharge,
  getChargeByCheckout,
  findOpenCharge,
  listChargesForBuyer,
  isEntitled,
  entitledRefIds,
  markChargePaid,
  markChargeFailed,
  expireStaleCharges,
  listCharges,
  chargeSummary,
  // wallets
  getWallet,
  listWallets,
  creditWallet,
  reserveWithdrawal,
  getWalletEntry,
  getWithdrawalByProviderRef,
  markWithdrawalSent,
  setWithdrawalProviderRef,
  clearWithdrawalProviderRef,
  listWalletEntries,
  settleWithdrawal,
  adjustWallet,
  walletStats,
  // follows + creator subscriptions
  getCreator,
  getCreatorSub,
  putCreatorSub,
  followCreator,
  getSubscription,
  activeSubscriptionCreatorIds,
  activateSubscription,
  cancelSubscription,
  // rooms
  insertRoom,
  getRoomById,
  getRoomBySlug,
  listRooms,
  setRoomStatus,
  roomStats,
  // friend circles
  insertCircle,
  getCircle,
  getCircleByInvite,
  listCirclesForAccount,
  listCircleMembers,
  addCircleMember,
  removeCircleMember,
  isCircleMember,
  circleStats,
  listAllCircles,
  // paid 1:1 bookings
  getBookingOffer,
  putBookingOffer,
  insertBooking,
  getBooking,
  listBookingsForAccount,
  listAllBookings,
  setBookingCharge,
  markBookingPaid,
  setBookingRoom,
  completeBooking,
  cancelBooking,
  bookingStats,
  // mapping (shared with the admin layer)
  mapPost,
  mapCharge,
  mapWallet,
  mapEntry,
  mapRoom,
  mapComment,
};
