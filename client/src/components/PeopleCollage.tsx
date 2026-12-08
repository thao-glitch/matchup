import { Link } from '../lib/router';

/**
 * A lifestyle collage for the lobby: girls and boys actually using the app —
 * a 1v1 call, a creator drop, a private circle and a live room. The photos are
 * stock (see `public/img/people/CREDITS.txt`); the small UI labels are drawn
 * in HTML so they stay crisp and match the product, rather than baking fake
 * screens into the images.
 */

interface Person {
  img: string;
  alt: string;
  name: string;
  place: string;
  activity: string;
  tag: string;
  to: string;
  /** Tailwind object-position so faces survive the crop. */
  pos: string;
  size: 'hero' | 'tile' | 'wide';
  tone: string;
}

const PEOPLE: Person[] = [
  {
    img: 'girl-phone.webp',
    alt: 'A young woman smiling at her phone during a video call',
    name: 'Amara',
    place: 'Nairobi',
    activity: 'On a 1v1 video call',
    tag: 'Live 1v1',
    to: '/match',
    pos: 'object-[center_28%]',
    size: 'hero',
    tone: 'bg-ok',
  },
  {
    img: 'boy-laptop.webp',
    alt: 'A young man on a laptop video call',
    name: 'Brian',
    place: 'Mombasa',
    activity: 'Hosting a live room',
    tag: 'Live room',
    to: '/live',
    pos: 'object-[center_35%]',
    size: 'tile',
    tone: 'bg-danger',
  },
  {
    img: 'boy-phone.webp',
    alt: 'A young man watching a video on his phone',
    name: 'Kevin',
    place: 'Kisumu',
    activity: 'Booking a 1v1 with a creator',
    tag: 'Booking',
    to: '/bookings',
    pos: 'object-[center_30%]',
    size: 'tile',
    tone: 'bg-accent',
  },
  {
    img: 'girl-smile.webp',
    alt: 'A young woman smiling while using her phone',
    name: 'Wanjiru',
    place: 'Nakuru',
    activity: 'Chatting in her circle',
    tag: 'Circle',
    to: '/circles',
    pos: 'object-[center_30%]',
    size: 'tile',
    tone: 'bg-warn',
  },
  {
    img: 'girl-creator.webp',
    alt: 'A young woman recording a video with a ring light',
    name: 'Zawadi',
    place: 'Nairobi',
    activity: 'Recording a paid post',
    tag: 'Creator',
    to: '/create',
    pos: 'object-[center_35%]',
    size: 'tile',
    tone: 'bg-accent',
  },
  {
    img: 'boy-wave.webp',
    alt: 'A young man waving during a video call',
    name: 'Tunde',
    place: 'Lagos',
    activity: 'Meeting someone new',
    tag: 'Live 1v1',
    to: '/match',
    pos: 'object-[center_42%]',
    size: 'wide',
    tone: 'bg-ok',
  },
];

function PhotoCard({ person, index }: { person: Person; index: number }) {
  const span =
    person.size === 'hero'
      ? 'col-span-2 row-span-2'
      : person.size === 'wide'
        ? 'col-span-2 sm:col-span-4'
        : '';

  return (
    <Link
      to={person.to}
      aria-label={`${person.tag}: ${person.name} in ${person.place}, ${person.activity}`}
      className={`group relative block overflow-hidden rounded-2xl border border-white/10 bg-surface-3 transition-colors hover:border-accent/40 ${span}`}
    >
      <img
        src={`/img/people/${person.img}`}
        alt={person.alt}
        loading={index < 3 ? 'eager' : 'lazy'}
        decoding="async"
        className={`h-full w-full object-cover ${person.pos} transition-transform duration-500 group-hover:scale-[1.03]`}
      />
      <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent" />

      <span className="absolute left-2.5 top-2.5 inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-black/50 px-2 py-1 text-[10px] font-semibold text-white backdrop-blur">
        <span className={`h-1.5 w-1.5 rounded-full ${person.tone}`} aria-hidden="true" />
        {person.tag}
      </span>

      <span className="absolute inset-x-2.5 bottom-2.5 block">
        <span className="block truncate text-xs font-bold text-white">{person.name}</span>
        <span className="block truncate text-[10px] leading-relaxed text-white/75">
          {person.place} · {person.activity}
        </span>
      </span>
    </Link>
  );
}

export default function PeopleCollage() {
  return (
    <section aria-labelledby="people-heading" className="mt-9">
      <h2
        id="people-heading"
        className="text-center text-sm font-semibold uppercase tracking-wide text-muted"
      >
        Real people. Real rooms.
      </h2>
      <p className="mx-auto mt-1 max-w-md text-center text-xs leading-relaxed text-muted">
        Girls and boys across Matchup — 1v1 video, creator drops, private circles and live
        rooms. Tap a face to try the same room.
      </p>
      <div className="mt-4 grid auto-rows-[132px] grid-cols-2 gap-2 sm:auto-rows-[150px] sm:grid-cols-4">
        {PEOPLE.map((person, index) => (
          <PhotoCard key={person.img} person={person} index={index} />
        ))}
      </div>
    </section>
  );
}
