import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { toast } from 'sonner';
import { useAuth } from '@/lib/AuthContext';
import { useLang } from '@/hooks/useLang';
import { Button } from '@/components/ui/button';

const GIS_SRC = 'https://accounts.google.com/gsi/client';
let gisPromise = null;

function loadGoogleIdentity() {
  if (window.google?.accounts?.id) return Promise.resolve();
  gisPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => {
      gisPromise = null;
      reject(new Error('Failed to load Google sign-in'));
    };
    document.head.appendChild(script);
  });
  return gisPromise;
}

function GoogleIcon() {
  return (
    <svg viewBox="0 0 48 48" className="h-4 w-4" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

/** Google's official sign-in button on the web (returns an ID token the API verifies); the native flow keeps its own button. */
export function GoogleButton() {
  const { signInWithGoogle, signInWithGoogleCredential } = useAuth();
  const { lang } = useLang();
  const containerRef = useRef(null);
  const native = Capacitor.isNativePlatform();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (native) return;
    let cancelled = false;
    loadGoogleIdentity()
      .then(() => {
        if (cancelled || !containerRef.current) return;
        window.google.accounts.id.initialize({
          client_id: import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID,
          callback: async ({ credential }) => {
            const { error } = await signInWithGoogleCredential(credential);
            if (error) toast.error(error.message);
          },
        });
        window.google.accounts.id.renderButton(containerRef.current, {
          theme: 'outline',
          size: 'large',
          text: 'continue_with',
          locale: lang,
          width: Math.min(containerRef.current.offsetWidth || 320, 400),
        });
      })
      .catch((err) => toast.error(err.message));
    return () => {
      cancelled = true;
    };
  }, [native, lang, signInWithGoogleCredential]);

  if (native) {
    const handleNative = async () => {
      setBusy(true);
      // Safety net: never leave the button spinning if Google never answers.
      const timeout = new Promise((resolve) =>
        setTimeout(() => resolve({ error: new Error('timeout') }), 90_000)
      );
      const { error } = await Promise.race([signInWithGoogle(), timeout]);
      setBusy(false);
      if (!error) return;
      const msg = String(error.message ?? '');
      if (/cancel/i.test(msg)) return; // user closed the Google sheet
      const he = lang === 'he';
      if (msg === 'timeout') toast.error(he ? 'ההתחברות עם Google לא הושלמה. נסו שוב.' : 'Google sign-in did not complete. Please try again.');
      else if (/invalid google token|401/i.test(msg)) toast.error(he ? 'Google לא אישר את ההתחברות. נסו שוב.' : 'Google did not confirm the sign-in. Please try again.');
      else toast.error(he ? `ההתחברות עם Google נכשלה: ${msg}` : `Google sign-in failed: ${msg}`);
    };
    return (
      <Button variant="outline" className="w-full" disabled={busy} onClick={handleNative}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <GoogleIcon />}
        {lang === 'he' ? 'המשך עם Google' : 'Continue with Google'}
      </Button>
    );
  }
  return <div ref={containerRef} className="flex w-full justify-center" />;
}
