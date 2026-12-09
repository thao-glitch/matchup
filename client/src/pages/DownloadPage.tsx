/**
 * Download page — the direct-download release page.
 *
 * The web app stays the web app; these are installable wrappers around the
 * exact same production build. Android is a Trusted Web Activity (Chrome
 * renders the site, so calls and uploads behave identically), and the desktop
 * app is a thin Electron window around the same URL. That also means a new
 * deploy updates every installed app without shipping a new installer.
 *
 * Every link uses the stable asset names on the latest GitHub release, so this
 * page never needs editing when the version number changes.
 */
import type { ReactNode } from 'react';
import { Link } from '../lib/router';
import HeroBanner from '../components/HeroBanner';
import { DownloadIcon, GlobeIcon } from '../components/icons';

const RELEASES = 'https://github.com/thao-glitch/matchup/releases/latest/download';

const ANDROID_APK = `${RELEASES}/Matchup-android.apk`;
const WINDOWS_SETUP = `${RELEASES}/Matchup-windows-setup.exe`;
const WINDOWS_PORTABLE = `${RELEASES}/Matchup-windows-portable.exe`;
const LINUX_APPIMAGE = `${RELEASES}/Matchup-linux-x86_64.AppImage`;
const LINUX_DEB = `${RELEASES}/Matchup-linux-amd64.deb`;

type Platform = 'android' | 'windows' | 'linux' | 'apple' | 'other';

function detectPlatform(): Platform {
  const ua = navigator.userAgent.toLowerCase();
  if (/android/.test(ua)) return 'android';
  if (/windows/.test(ua)) return 'windows';
  if (/linux/.test(ua)) return 'linux';
  if (/iphone|ipad|ipod|macintosh|mac os x/.test(ua)) return 'apple';
  return 'other';
}

interface CardProps {
  tag: string;
  title: string;
  text: string;
  children: ReactNode;
}

function Card({ tag, title, text, children }: CardProps) {
  return (
    <section className="card flex h-full flex-col p-5">
      <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-accent">{tag}</p>
      <h2 className="mt-1 text-base font-bold text-ink">{title}</h2>
      <p className="mt-1 flex-1 text-xs leading-relaxed text-muted">{text}</p>
      <div className="mt-4 flex flex-wrap gap-2">{children}</div>
    </section>
  );
}

function DownloadButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className="btn btn-primary px-4 py-2 text-xs">
      <DownloadIcon className="h-4 w-4" />
      {children}
    </a>
  );
}

export default function DownloadPage() {
  const platform = detectPlatform();

  const recommended =
    platform === 'android'
      ? { href: ANDROID_APK, label: 'Download for Android', note: 'APK · 1.2 MB · Android 7+' }
      : platform === 'windows'
        ? { href: WINDOWS_SETUP, label: 'Download for Windows', note: 'Installer · Windows 10/11 · 64-bit' }
        : platform === 'linux'
          ? { href: LINUX_APPIMAGE, label: 'Download for Linux', note: 'AppImage · 64-bit' }
          : null;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <HeroBanner
        img="/img/hero-live.webp"
        eyebrow="Apps & installers"
        title="Take Matchup with you"
        text="The same accounts, calls, creators and wallet — in a home-screen app or a desktop window. Download once; updates arrive with the site."
      />

      {recommended ? (
        <section className="card flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0">
            <p className="label">Recommended for this device</p>
            <p className="mt-1 text-sm font-semibold text-ink">{recommended.note}</p>
          </div>
          <a href={recommended.href} className="btn btn-primary px-5 py-2.5 text-sm">
            <DownloadIcon className="h-4.5 w-4.5" />
            {recommended.label}
          </a>
        </section>
      ) : (
        <section className="card flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0">
            <p className="label">You are on the web</p>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Matchup works right here in the browser. Pick an installer below if you want a native window.
            </p>
          </div>
          <a href={ANDROID_APK} className="btn btn-primary px-4 py-2 text-xs">
            <DownloadIcon className="h-4 w-4" />
            Android APK
          </a>
        </section>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Card
          tag="Android"
          title="Matchup for Android"
          text="Runs the live site in Chrome, so video calls and camera uploads are identical to the web. Requires Android 7 or newer and Chrome."
        >
          <DownloadButton href={ANDROID_APK}>Download APK · 1.2 MB</DownloadButton>
        </Card>

        <Card
          tag="Desktop"
          title="Matchup for Windows"
          text="A dedicated window for the web app. The installer adds a Start-menu shortcut; the portable file runs without installing."
        >
          <DownloadButton href={WINDOWS_SETUP}>Windows installer</DownloadButton>
          <a href={WINDOWS_PORTABLE} className="btn btn-ghost px-3 py-2 text-xs">
            Portable
          </a>
        </Card>

        <Card
          tag="Desktop"
          title="Matchup for Linux"
          text="Use the AppImage on most distributions, or the .deb on Debian and Ubuntu. The AppImage needs no installation."
        >
          <DownloadButton href={LINUX_APPIMAGE}>AppImage</DownloadButton>
          <a href={LINUX_DEB} className="btn btn-ghost px-3 py-2 text-xs">
            .deb
          </a>
        </Card>

        <Card
          tag="iPhone · iPad · Mac"
          title="Use the web app"
          text="Matchup runs in Safari and Chrome on Apple devices. Native iOS and macOS builds need an Apple developer account and are not available yet."
        >
          <Link to="/" className="btn btn-ghost px-3 py-2 text-xs">
            <GlobeIcon className="h-4 w-4" />
            Open Matchup
          </Link>
        </Card>
      </div>

      <section className="card space-y-3 p-5 text-xs leading-relaxed text-muted">
        <p className="label">Installing</p>
        <p>
          <span className="font-semibold text-ink">Android:</span> open the downloaded APK, then allow
          “install unknown apps” for your browser if Android asks. The app opens Matchup in Chrome.
        </p>
        <p>
          <span className="font-semibold text-ink">Linux AppImage:</span> make it executable once
          (<code className="rounded bg-white/10 px-1 py-0.5 text-ink">chmod +x Matchup-*.AppImage</code>),
          then double-click it. For the .deb, run{' '}
          <code className="rounded bg-white/10 px-1 py-0.5 text-ink">sudo apt install ./Matchup-*.deb</code>.
        </p>
        <p>
          <span className="font-semibold text-ink">Windows:</span> SmartScreen may warn because the
          installer is not code-signed yet — choose “More info” then “Run anyway”.
        </p>
        <p>
          All installers load the same production app, so you sign in with the account you already
          have. Nothing is copied to a second account.
        </p>
      </section>

      <p className="text-center text-xs text-muted">
        Prefer the browser?{' '}
        <Link to="/" className="text-accent hover:underline">
          Continue on the web
        </Link>
        .
      </p>
    </div>
  );
}
