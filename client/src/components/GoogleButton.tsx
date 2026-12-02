/**
 * "Continue with Google" — Google Identity Services, rendered only when the
 * owner has pasted a client ID in `/admin` → Settings.
 *
 * The flow needs no client secret and no redirect URI: Google's script hands
 * the browser a signed ID token, the server verifies it with Google, and the
 * result is an ordinary Matchup session. A brand-new account is announced via
 * `onNewUser` so the caller can collect the age/gender/country profile the
 * platform actually needs (Google is the identity, not the profile).
 */
import { useEffect, useRef, useState } from 'react';
import { AuthError, googleSignIn } from '../lib/auth';
import { loadConfig } from '../lib/config';
import type { AccountUser } from '../types';

const GIS_SRC = 'https://accounts.google.com/gsi/client';

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (options: {
            client_id: string;
            callback: (response: { credential?: string }) => void;
            ux_mode?: 'popup' | 'redirect';
          }) => void;
          renderButton: (element: HTMLElement, options: Record<string, unknown>) => void;
        };
      };
    };
  }
}

/** Load Google's script once per page, shared by every button instance. */
let gisPromise: Promise<void> | null = null;
function loadGis(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${GIS_SRC}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('gis')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisPromise = null;
      reject(new Error('gis'));
    };
    document.head.appendChild(script);
  });
  return gisPromise;
}

export interface GoogleButtonProps {
  /** An account that already exists — signed straight in. */
  onSignedIn: (user: AccountUser) => void;
  /** A fresh account with a placeholder profile — collect the real one. */
  onNewUser: (user: AccountUser) => void;
  /** Human-readable failure text; the caller renders it next to the form. */
  onError: (message: string) => void;
  disabled?: boolean;
}

export default function GoogleButton({ onSignedIn, onNewUser, onError, disabled }: GoogleButtonProps) {
  const holder = useRef<HTMLDivElement | null>(null);
  const [clientId, setClientId] = useState('');
  const busy = useRef(false);

  // The GIS callback is registered once; these refs keep it pointing at the
  // current render's handlers without re-initializing the script.
  const handlers = useRef({ onSignedIn, onNewUser, onError });
  handlers.current = { onSignedIn, onNewUser, onError };

  useEffect(() => {
    let alive = true;
    loadConfig()
      .then((config) => {
        if (alive) setClientId(String(config.auth?.googleClientId || '').trim());
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!clientId) return;
    let alive = true;
    loadGis()
      .then(() => {
        const api = window.google?.accounts?.id;
        if (!alive || !holder.current || !api) return;
        holder.current.innerHTML = '';
        api.initialize({
          client_id: clientId,
          ux_mode: 'popup',
          callback: (response) => {
            const credential = response?.credential;
            if (!credential || busy.current) return;
            busy.current = true;
            void (async () => {
              try {
                const result = await googleSignIn(credential);
                if (result.isNew) handlers.current.onNewUser(result.user);
                else handlers.current.onSignedIn(result.user);
              } catch (err) {
                handlers.current.onError(
                  err instanceof AuthError ? err.message : 'Google sign-in failed — try again.',
                );
              } finally {
                busy.current = false;
              }
            })();
          },
        });
        api.renderButton(holder.current, {
          type: 'standard',
          theme: 'filled_black',
          size: 'large',
          text: 'continue_with',
          shape: 'pill',
          width: 320,
        });
      })
      .catch(() => {
        if (alive) handlers.current.onError('Google sign-in could not load — check your connection.');
      });
    return () => {
      alive = false;
    };
  }, [clientId]);

  if (!clientId) return null;
  return (
    <div
      ref={holder}
      className={`mt-4 flex justify-center ${disabled ? 'pointer-events-none opacity-50' : ''}`}
    />
  );
}
