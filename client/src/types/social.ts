/**
 * Wire types for the social platform — mirrored from `docs/PLATFORM.md`.
 *
 * Kept separate from `types.ts` (which is the signaling contract) so the video
 * app's frozen protocol file stays untouched by anything social.
 */

/** A post as any viewer sees it — `owned`/`liked` are per-viewer flags. */
export interface Post {
  id: number;
  creatorId: number;
  creatorName: string;
  creatorCountry: string;
  /** Banned creators are hidden from the action row; the server refuses too. */
  creatorBanned?: boolean;
  /** The creator's photo, or null so the UI falls back to their first letter. */
  creatorAvatarUrl?: string | null;
  /**
   * How long a purchase buys, in minutes. `null` marks pre-timed-access rows
   * (permanent purchases). Every new paid post is timed — the creator picks
   * the window and the server clamps it to 1…1440.
   */
  accessMinutes?: number | null;
  /** Viewer-specific follow state, annotated by the feed/detail endpoints. */
  creatorFollowing?: boolean;
  creatorSubscribed?: boolean;
  /** The creator's current offer, so a post can subscribe without a detour. */
  creatorSubscription?: CreatorSubscriptionOffer;
  type: 'image' | 'video' | 'link' | 'text';
  caption: string;
  /** Non-null when the post belongs to a private friend circle. */
  circleId?: number | null;
  /** `/api/posts/<id>/media` when the viewer may see it, otherwise null. */
  mediaUrl: string | null;
  /**
   * The intentionally blurred teaser (`/api/posts/<id>/preview`). Present even
   * when `mediaUrl` is null, so a locked card can look blurred instead of
   * showing a flat placeholder.
   */
  previewUrl?: string | null;
  linkUrl: string | null;
  price: number;
  currency: string;
  isAdult: boolean;
  /** Creator-marked sensitive media: blurred until the viewer reveals it. */
  isSensitive?: boolean;
  status: 'active' | 'hidden' | 'removed';
  views: number;
  likes: number;
  comments: number;
  purchases: number;
  liked: boolean;
  owned: boolean;
  /** ISO timestamp. */
  createdAt: string;
}

export interface Comment {
  id: number;
  postId: number;
  username: string;
  /** The commenter's photo, or null so the UI falls back to a letter. */
  avatarUrl?: string | null;
  body: string;
  status: string;
  createdAt: string;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  size: number;
}

/** One STK push — `pending` → the phone has the prompt up; poll until it moves. */
export interface Charge {
  id: number;
  purpose: 'post' | 'room' | 'premium' | 'sub' | 'booking';
  refId: number;
  amount: number;
  currency: string;
  commission: number;
  net: number;
  /** `premium` only: the period stamped onto the charge when it was opened. */
  premiumDays: number | null;
  /** `sub` only: the subscription period quoted when the prompt was opened. */
  periodDays: number | null;
  status: 'pending' | 'paid' | 'failed' | 'expired';
  phone: string;
  mpesaRef: string | null;
  checkoutRequestId: string | null;
  error: string | null;
  createdAt: string;
  paidAt: string | null;
}

export interface Wallet {
  accountId: number;
  username: string;
  balance: number;
  lifetimeIn: number;
  /** Reserved + approved withdrawals. */
  lifetimeOut: number;
  /** Approved withdrawals only. */
  paidOut?: number;
  /** Pending reservations not yet paid. */
  pendingOut?: number;
  updatedAt: string | null;
}

export interface WalletEntry {
  id: number;
  accountId: number;
  amount: number;
  kind: 'sale' | 'adjustment' | 'withdrawal';
  status: 'posted' | 'pending' | 'approved' | 'rejected' | 'failed';
  chargeId: number | null;
  memo: string | null;
  phone?: string | null;
  receipt?: string | null;
  resultCode?: string | null;
  resultDesc?: string | null;
  username?: string;
  createdAt: string;
}

export interface Room {
  id: number;
  slug: string;
  title: string;
  kind: 'group' | 'conference';
  hostId: number;
  hostName: string;
  price: number;
  currency: string;
  isAdult: boolean;
  maxParticipants: number;
  status: 'live' | 'ended';
  participants: number;
  /** Set for friend-circle rooms; null for public rooms. */
  circleId?: number | null;
  /** Set for a paid 1:1 booking room; null otherwise. */
  bookingId?: number | null;
  createdAt: string;
}

/** Roster entry broadcast on `room:state` / returned by `room:joined`. */
export interface RoomPeer {
  id: number;
  username: string;
  country?: string;
}

/** What `GET /api/rooms/:slug` says about this viewer's right to enter. */
export interface RoomAccess {
  room: Room;
  entitled: boolean;
  canEnter: boolean;
  reason: string | null;
}

/** The public economics block from `GET /api/config`. */
export interface CommerceConfig {
  enabled: boolean;
  social: boolean;
  groups: boolean;
  circles: boolean;
  bookings: boolean;
  adult: boolean;
  /** The house cut on every sale, in percent (0–50). */
  commissionRate: number;
  minPrice: number;
  maxPrice: number;
  currency: string;
  /**
   * Whether Daraja can actually take money right now (credentials + shortcode
   * + passkey all present). Every payment is an STK push, so this decides
   * whether a Pay button can promise a prompt at all.
   */
  mpesaReady: boolean;
  /** True when withdrawals are paid out instantly through Daraja B2C. */
  payoutsReady: boolean;
}

/** Payment inputs shared by the pay sheet for posts, rooms and subscriptions. */
export interface PayTarget {
  purpose: 'post' | 'room' | 'sub' | 'booking';
  refId: number;
  amount: number;
  currency: string;
  title: string;
  /** `sub` only: shown as "for N days" under the amount. */
  periodDays?: number;
}

/** What a creator charges for access — `enabled: false` means no subscribers. */
export interface CreatorSubscriptionOffer {
  enabled: boolean;
  price: number;
  currency: string;
  periodDays: number;
  perk: string;
}

/** One subscriber/creator pair; renewals extend `expiresAt` in place. */
export interface Subscription {
  id: number;
  subscriberId: number;
  creatorId: number;
  status: 'active' | 'canceled' | 'expired';
  price: number;
  currency: string;
  periodDays: number;
  chargeId: number | null;
  startedAt: string;
  expiresAt: string | null;
  canceledAt: string | null;
}

/** The public creator card behind `/creator/:id`. */
export interface Creator {
  id: number;
  username: string;
  country: string;
  banned: boolean;
  /** Public profile photos, or null when the creator has not set one. */
  avatarUrl?: string | null;
  bannerUrl?: string | null;
  createdAt: string;
  followers: number;
  following: number;
  posts: number;
  subscribers: number;
  subscription: CreatorSubscriptionOffer;
  /** The creator's paid 1:1 offer (contact is revealed only after payment). */
  booking?: BookingOffer;
  viewer: {
    isSelf: boolean;
    following: boolean;
    subscribed: boolean;
    subscription: Subscription | null;
  };
}

/** A private friend circle. */
export interface Circle {
  id: number;
  name: string;
  description: string;
  ownerId: number;
  ownerName: string;
  inviteCode: string;
  members: number;
  /** Present on `GET /api/circles` (my list). */
  myRole?: 'owner' | 'member';
  createdAt: string;
}

export interface CircleMember {
  accountId: number;
  username: string;
  role: 'owner' | 'member';
  joinedAt: string;
}

export interface CircleDetail {
  circle: Circle;
  members: CircleMember[];
  viewer: { isOwner: boolean };
}

/** The seller's own 1:1 offer. `contact` is private until a booking is paid. */
export interface BookingOffer {
  enabled: boolean;
  price: number;
  currency: string;
  blurb: string;
  contact: string;
}

/** One paid 1:1 order. */
export interface Booking {
  id: number;
  sellerId: number;
  sellerName: string;
  buyerId: number;
  buyerName: string;
  price: number;
  currency: string;
  note: string;
  status: 'pending' | 'paid' | 'completed' | 'cancelled';
  chargeId: number | null;
  roomSlug: string | null;
  /** Revealed only to the two participants after payment. */
  sellerContact: string | null;
  buyerPhone: string | null;
  chargeStatus: string | null;
  /** Present on `GET /api/bookings` (which side this viewer is on). */
  role: 'seller' | 'buyer';
  createdAt: string;
  paidAt: string | null;
  completedAt: string | null;
}
