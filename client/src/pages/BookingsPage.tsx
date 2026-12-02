/**
 * Bookings — paid 1:1 orders, from both sides.
 *
 * A booking starts as a pending order when a buyer taps "Book" on a creator
 * card, is paid with the same M-PESA sheet as everything else, and then turns
 * into a private two-person room plus the seller's contact detail. The buyer
 * sees the contact after payment; the seller sees the buyer's M-PESA number.
 *
 * Nothing here is trusted: the server decides which side the viewer is on and
 * only returns contact details once the receipt reads `paid`.
 */
import { useCallback, useEffect, useState } from 'react';
import type { PageProps } from '../shell/pageProps';
import type { Booking, PayTarget } from '../types/social';
import { Link } from '../lib/router';
import {
  SocialError,
  cancelBooking,
  completeBooking,
  formatKes,
  listBookings,
  timeAgo,
} from '../lib/social';
import PaySheet from '../components/PaySheet';
import { AlertIcon, CheckIcon, SpinnerIcon, VideoIcon } from '../components/icons';

type Filter = 'all' | 'buyer' | 'seller';

const STATUS_STYLE: Record<Booking['status'], string> = {
  pending: 'bg-warn/15 text-warn',
  paid: 'bg-ok/15 text-ok',
  completed: 'bg-accent/15 text-accent',
  cancelled: 'bg-white/10 text-muted',
};

export default function BookingsPage({ account, config, requireAuth }: PageProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [items, setItems] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [payTarget, setPayTarget] = useState<PayTarget | null>(null);

  const enabled = config.commerce.enabled && config.commerce.bookings;

  const load = useCallback(async () => {
    if (!account) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await listBookings({ role: filter, size: 50 });
      setItems(data.items);
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'Your bookings could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [account, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(id: number, action: 'complete' | 'cancel') {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const { booking } =
        action === 'complete' ? await completeBooking(id) : await cancelBooking(id);
      setItems((prev) => prev.map((row) => (row.id === booking.id ? booking : row)));
      setNotice(action === 'complete' ? 'Booking marked complete.' : 'Booking cancelled.');
    } catch (err) {
      setError(err instanceof SocialError ? err.message : 'That booking could not be updated.');
    } finally {
      setBusyId(null);
    }
  }

  if (!account) {
    return (
      <div className="mx-auto max-w-md card p-6 text-center">
        <p className="text-sm text-muted">Sign in to see your 1:1 bookings.</p>
        <button
          type="button"
          className="btn btn-primary mt-3"
          onClick={() => requireAuth('Sign in to see your bookings.')}
        >
          Sign in
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-bold text-ink">1:1 bookings</h1>
        <span className="flex-1" />
        <Link to="/circles" className="btn btn-ghost px-3 py-1.5 text-xs">
          Circles
        </Link>
      </div>

      {!enabled && (
        <p className="rounded-xl border border-warn/30 bg-warn/10 px-4 py-3 text-sm text-warn">
          Paid 1:1 bookings are switched off right now.
        </p>
      )}

      <div className="flex gap-1.5">
        {(['all', 'buyer', 'seller'] as Filter[]).map((key) => (
          <button
            key={key}
            type="button"
            className={`btn px-3 py-1.5 text-xs ${
              filter === key ? 'btn-primary' : 'btn-ghost'
            }`}
            onClick={() => setFilter(key)}
          >
            {key === 'all' ? 'All' : key === 'buyer' ? 'Buying' : 'Selling'}
          </button>
        ))}
      </div>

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

      {loading ? (
        <p className="card flex items-center gap-2 p-6 text-sm text-muted">
          <SpinnerIcon className="h-4 w-4" /> Loading bookings…
        </p>
      ) : items.length === 0 ? (
        <div className="card space-y-2 p-6 text-center">
          <p className="text-sm text-muted">
            No bookings yet. Open someone&apos;s profile and tap “Book a 1:1”.
          </p>
          <Link to="/explore" className="btn btn-ghost px-3 py-1.5 text-xs">
            Find creators
          </Link>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((booking) => {
            const counterpart =
              booking.role === 'buyer' ? booking.sellerName : booking.buyerName;
            const settled = booking.status === 'paid' || booking.status === 'completed';
            return (
              <article key={booking.id} className="card space-y-3 p-4">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-ink">
                      {booking.role === 'buyer' ? 'You booked' : 'Booked by'}{' '}
                      <Link to={`/creator/${booking.role === 'buyer' ? booking.sellerId : booking.buyerId}`} className="text-accent hover:underline">
                        @{counterpart}
                      </Link>
                    </p>
                    <p className="text-[11px] text-muted">
                      {timeAgo(booking.createdAt)} · {booking.role === 'buyer' ? 'buying' : 'selling'}
                    </p>
                    {booking.note && (
                      <p className="mt-1.5 text-xs leading-relaxed text-muted">“{booking.note}”</p>
                    )}
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-bold tabular-nums text-ink">
                      {formatKes(booking.price)}
                    </p>
                    <span
                      className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${STATUS_STYLE[booking.status]}`}
                    >
                      {booking.status}
                    </span>
                  </div>
                </div>

                {settled && (
                  <div className="grid gap-2 rounded-xl border border-white/10 bg-surface-3/60 px-3 py-2.5 text-xs sm:grid-cols-2">
                    <p className="text-muted">
                      Seller contact:{' '}
                      <span className="font-semibold text-ink">
                        {booking.sellerContact || '—'}
                      </span>
                    </p>
                    {booking.role === 'seller' && (
                      <p className="text-muted">
                        Buyer M-PESA:{' '}
                        <span className="font-semibold text-ink">
                          {booking.buyerPhone || '—'}
                        </span>
                      </p>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {booking.role === 'buyer' && booking.status === 'pending' && (
                    <button
                      type="button"
                      className="btn btn-primary px-3 py-1.5 text-xs"
                      onClick={() =>
                        setPayTarget({
                          purpose: 'booking',
                          refId: booking.id,
                          amount: booking.price,
                          currency: booking.currency,
                          title: `1:1 with @${booking.sellerName}`,
                        })
                      }
                    >
                      Pay {formatKes(booking.price)}
                    </button>
                  )}
                  {booking.roomSlug && settled && (
                    <Link to={`/room/${booking.roomSlug}`} className="btn btn-primary px-3 py-1.5 text-xs">
                      <VideoIcon className="h-3.5 w-3.5" /> Open room
                    </Link>
                  )}
                  {booking.status === 'paid' && (
                    <button
                      type="button"
                      className="btn btn-ghost px-3 py-1.5 text-xs"
                      disabled={busyId === booking.id}
                      onClick={() => void act(booking.id, 'complete')}
                    >
                      {busyId === booking.id && <SpinnerIcon className="h-3.5 w-3.5" />}
                      Mark complete
                    </button>
                  )}
                  {booking.role === 'buyer' && booking.status === 'pending' && (
                    <button
                      type="button"
                      className="btn btn-ghost px-3 py-1.5 text-xs"
                      disabled={busyId === booking.id}
                      onClick={() => void act(booking.id, 'cancel')}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {payTarget && (
        <PaySheet
          target={payTarget}
          config={config}
          account={account}
          onRequireAuth={() => requireAuth('Sign in to pay for a booking.')}
          onPaid={() => {
            setPayTarget(null);
            setNotice('Payment received — the room and contact details are ready.');
            void load();
          }}
          onClose={() => setPayTarget(null)}
        />
      )}
    </div>
  );
}
