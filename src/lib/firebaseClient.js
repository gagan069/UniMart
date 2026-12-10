/**
 * UniMart Cloud Mode — Lazy-Loaded Firebase Web SDK Client (Auth only in C2)
 *
 * Security & Mode Isolation Guarantees:
 *   - Never imported or initialized in Java/MySQL Backend Mode or Demo/Showcase Mode.
 *   - Uses `inMemoryPersistence` during C2 so zero Firebase refresh tokens are stored
 *     in browser localStorage or IndexedDB, preventing browser Firebase credentials from
 *     outliving the server-controlled HttpOnly session cookie.
 *   - Only uses public VITE_FIREBASE_* Web App config (never server service account keys).
 */

import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  setPersistence,
  inMemoryPersistence,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithPopup,
  GoogleAuthProvider,
  signOut
} from 'firebase/auth';
import { IS_CLOUD_MODE } from './demoMode.js';

const CLOUD_APP_NAME = 'unimart-cloud-web';
let cachedAuthPromise = null;

function readPublicFirebaseConfig() {
  const apiKey = String(import.meta.env.VITE_FIREBASE_API_KEY || '').trim();
  const authDomain = String(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '').trim();
  const projectId = String(import.meta.env.VITE_FIREBASE_PROJECT_ID || '').trim();
  const appId = String(import.meta.env.VITE_FIREBASE_APP_ID || '').trim();

  if (!apiKey || !projectId || apiKey.startsWith('REPLACE_WITH_')) {
    throw new Error(
      'Firebase Cloud Mode is not configured. Set VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, VITE_FIREBASE_PROJECT_ID, and VITE_FIREBASE_APP_ID.'
    );
  }

  return {
    apiKey,
    authDomain: authDomain || `${projectId}.firebaseapp.com`,
    projectId,
    ...(appId ? { appId } : {})
  };
}

function buildActionCodeSettings() {
  if (typeof window === 'undefined' || !window.location?.origin) return undefined;
  return {
    url: `${window.location.origin}/login`,
    handleCodeInApp: false
  };
}

export async function getCloudFirebaseAuth() {
  if (!IS_CLOUD_MODE) {
    throw new Error('Firebase client SDK can only be initialized in Cloud Mode (VITE_APP_MODE=cloud).');
  }
  if (cachedAuthPromise) {
    return cachedAuthPromise;
  }

  cachedAuthPromise = (async () => {
    const config = readPublicFirebaseConfig();
    const existing = getApps().find((a) => a.name === CLOUD_APP_NAME);
    const app = existing ? getApp(CLOUD_APP_NAME) : initializeApp(config, CLOUD_APP_NAME);
    const auth = getAuth(app);

    // Keep Firebase Web Auth strictly in-memory so browser credentials never outlive
    // UniMart's server-authoritative HttpOnly session cookie or leak into localStorage.
    await setPersistence(auth, inMemoryPersistence);

    const emulatorHost = String(import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST || '').trim();
    if (emulatorHost) {
      const normalizedHost = /^https?:\/\//i.test(emulatorHost)
        ? emulatorHost
        : `http://${emulatorHost}`;
      connectAuthEmulator(auth, normalizedHost, { disableWarnings: true });
    }

    return auth;
  })().catch((err) => {
    cachedAuthPromise = null;
    throw err;
  });

  return cachedAuthPromise;
}

export async function createCloudEmailAccount(email, password) {
  const auth = await getCloudFirebaseAuth();
  return createUserWithEmailAndPassword(auth, email, password);
}

export async function signInCloudEmailAccount(email, password) {
  const auth = await getCloudFirebaseAuth();
  return signInWithEmailAndPassword(auth, email, password);
}

export async function signInCloudGooglePopup() {
  const auth = await getCloudFirebaseAuth();
  const provider = new GoogleAuthProvider();
  // UX hint only — exact domain authorization is strictly enforced on the server!
  provider.setCustomParameters({
    hd: 'chitkara.edu.in',
    prompt: 'select_account'
  });
  return signInWithPopup(auth, provider);
}

export async function sendCloudVerificationLink(firebaseUser) {
  const auth = await getCloudFirebaseAuth();
  const targetUser = firebaseUser || auth.currentUser;
  if (!targetUser) {
    throw new Error('Sign in with your college email and password first to resend the verification link.');
  }
  const settings = buildActionCodeSettings();
  await sendEmailVerification(targetUser, settings);
  return { sent: true };
}

export async function reloadCloudUserAndGetToken(forceRefresh = true) {
  const auth = await getCloudFirebaseAuth();
  const current = auth.currentUser;
  if (!current) return null;
  await current.reload();
  const idToken = await current.getIdToken(forceRefresh);
  return {
    user: current,
    email: current.email || '',
    emailVerified: Boolean(current.emailVerified),
    idToken
  };
}

export async function sendCloudPasswordResetLink(email) {
  const auth = await getCloudFirebaseAuth();
  const settings = buildActionCodeSettings();
  await sendPasswordResetEmail(auth, email, settings);
}

export async function signOutCloudClient() {
  if (!IS_CLOUD_MODE || !cachedAuthPromise) return;
  try {
    const auth = await cachedAuthPromise;
    await signOut(auth);
  } catch {
    // Non-fatal client cleanup
  }
}
