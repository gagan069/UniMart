/**
 * UniMart Cloud Mode — Lazy-Loaded Firebase Web SDK Client (Auth + Scoped Signal Firestore)
 *
 * Security & Mode Isolation Guarantees:
 *   - Never imported or initialized in Java/MySQL Backend Mode or Demo/Showcase Mode.
 *   - Uses `inMemoryPersistence` so zero Firebase refresh tokens are stored
 *     in browser localStorage or IndexedDB, preventing browser Firebase credentials from
 *     outliving the server-controlled HttpOnly session cookie.
 *   - Firestore client listens ONLY to `/users/{uid}/chatSignals/inbox` using a
 *     session-linked custom token (`POST /api/auth/realtime-token`) that security rules
 *     immediately deny on logout, global revocation, expiry, or account suspension.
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
  signInWithCustomToken,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithPopup,
  GoogleAuthProvider,
  signOut
} from 'firebase/auth';
import {
  getFirestore,
  connectFirestoreEmulator,
  doc as firestoreDoc,
  onSnapshot as firestoreOnSnapshot
} from 'firebase/firestore';
import { IS_CLOUD_MODE } from './demoMode.js';

const CLOUD_APP_NAME = 'unimart-cloud-web';
let cachedServicesPromise = null;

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

function parseFirestoreEmulatorHost(rawHost) {
  const cleaned = String(rawHost || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon <= 0) return { host: cleaned, port: 8080 };
  const host = cleaned.slice(0, lastColon);
  const port = Number.parseInt(cleaned.slice(lastColon + 1), 10);
  if (!host || !Number.isFinite(port)) return null;
  return { host, port };
}

async function getCloudFirebaseServices() {
  if (!IS_CLOUD_MODE) {
    throw new Error('Firebase client SDK can only be initialized in Cloud Mode (VITE_APP_MODE=cloud).');
  }
  if (cachedServicesPromise) {
    return cachedServicesPromise;
  }

  cachedServicesPromise = (async () => {
    const config = readPublicFirebaseConfig();
    const existing = getApps().find((a) => a.name === CLOUD_APP_NAME);
    const app = existing ? getApp(CLOUD_APP_NAME) : initializeApp(config, CLOUD_APP_NAME);
    const auth = getAuth(app);
    const db = getFirestore(app);

    // Keep Firebase Web Auth strictly in-memory so browser credentials never outlive
    // UniMart's server-authoritative HttpOnly session cookie or leak into localStorage.
    await setPersistence(auth, inMemoryPersistence);

    if (!existing) {
      const authEmuHost = String(import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST || '').trim();
      if (authEmuHost) {
        const normalizedHost = /^https?:\/\//i.test(authEmuHost)
          ? authEmuHost
          : `http://${authEmuHost}`;
        connectAuthEmulator(auth, normalizedHost, { disableWarnings: true });
      }

      const fsEmuRaw = String(import.meta.env.VITE_FIRESTORE_EMULATOR_HOST || '').trim();
      const fsEmu = parseFirestoreEmulatorHost(fsEmuRaw);
      if (fsEmu) {
        connectFirestoreEmulator(db, fsEmu.host, fsEmu.port);
      }
    }

    return { app, auth, db };
  })().catch((err) => {
    cachedServicesPromise = null;
    throw err;
  });

  return cachedServicesPromise;
}

export async function getCloudFirebaseAuth() {
  const { auth } = await getCloudFirebaseServices();
  return auth;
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

export async function authenticateCloudRealtimeClient(customToken) {
  if (!customToken) {
    throw new Error('Missing realtime custom authentication token.');
  }
  const { auth } = await getCloudFirebaseServices();
  return signInWithCustomToken(auth, customToken);
}

export async function subscribeToCloudInboxSignal(uid, onSignal, onError) {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) {
    throw new Error('User ID is required for realtime inbox subscription.');
  }
  const { db } = await getCloudFirebaseServices();
  const signalRef = firestoreDoc(db, 'users', cleanUid, 'chatSignals', 'inbox');
  const unsubscribe = firestoreOnSnapshot(
    signalRef,
    (snapshot) => {
      if (typeof onSignal === 'function') {
        onSignal(snapshot.exists() ? snapshot.data() : null, {
          fromCache: Boolean(snapshot.metadata?.fromCache)
        });
      }
    },
    (err) => {
      if (typeof onError === 'function') {
        onError(err);
      }
    }
  );
  return unsubscribe;
}

export async function signOutCloudClient() {
  if (!IS_CLOUD_MODE || !cachedServicesPromise) return;
  try {
    const { auth } = await cachedServicesPromise;
    await signOut(auth);
  } catch {
    // Non-fatal client cleanup
  }
}
