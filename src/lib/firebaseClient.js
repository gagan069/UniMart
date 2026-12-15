/**
 * UniMart Cloud Mode — Split Lazy-Loaded Firebase Web SDK Client (Auth + Scoped Signal Firestore)
 *
 * Security & Mode Isolation Guarantees:
 *   - Never imported or initialized in Java/MySQL Backend Mode or Demo/Showcase Mode.
 *   - Never statically imports `firebase/app`, `firebase/auth`, or `firebase/firestore` at top level,
 *     so unauthenticated guests download 0 KB of Firebase SDK and Auth-only pages (`/login`) never
 *     download `firebase/firestore`.
 *   - Uses `inMemoryPersistence` so zero Firebase refresh tokens are stored
 *     in browser localStorage or IndexedDB, preventing browser Firebase credentials from
 *     outliving the server-controlled HttpOnly session cookie.
 *   - Firestore client listens ONLY to `/users/{uid}/chatSignals/inbox` using a
 *     session-linked custom token (`POST /api/auth/realtime-token`) that security rules
 *     immediately deny on logout, global revocation, expiry, or account suspension.
 *   - Only uses public VITE_FIREBASE_* Web App config (never server service account keys).
 */

import { IS_CLOUD_MODE } from './demoMode.js';
import { hasFirebaseLoaded, markFirebaseLoaded } from './firebaseState.js';

const CLOUD_APP_NAME = 'unimart-cloud-web';
let cachedAppPromise = null;
let cachedAuthServicesPromise = null;
let cachedFirestoreServicesPromise = null;
let authEmulatorConnected = false;
let firestoreEmulatorConnected = false;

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

async function getCloudFirebaseApp() {
  if (!IS_CLOUD_MODE) {
    throw new Error('Firebase client SDK can only be initialized in Cloud Mode (VITE_APP_MODE=cloud).');
  }
  if (cachedAppPromise) {
    return cachedAppPromise;
  }

  cachedAppPromise = (async () => {
    const appMod = await import('firebase/app');
    const config = readPublicFirebaseConfig();
    const existing = appMod.getApps().find((a) => a.name === CLOUD_APP_NAME);
    const app = existing ? appMod.getApp(CLOUD_APP_NAME) : appMod.initializeApp(config, CLOUD_APP_NAME);
    markFirebaseLoaded();
    return app;
  })().catch((err) => {
    cachedAppPromise = null;
    throw err;
  });

  return cachedAppPromise;
}

async function getCloudAuthServices() {
  if (!IS_CLOUD_MODE) {
    throw new Error('Firebase client SDK can only be initialized in Cloud Mode (VITE_APP_MODE=cloud).');
  }
  if (cachedAuthServicesPromise) {
    return cachedAuthServicesPromise;
  }

  cachedAuthServicesPromise = (async () => {
    const [app, authMod] = await Promise.all([
      getCloudFirebaseApp(),
      import('firebase/auth')
    ]);
    const auth = authMod.getAuth(app);

    // Keep Firebase Web Auth strictly in-memory so browser credentials never outlive
    // UniMart's server-authoritative HttpOnly session cookie or leak into localStorage.
    await authMod.setPersistence(auth, authMod.inMemoryPersistence);

    if (!authEmulatorConnected) {
      const authEmuHost = String(import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST || '').trim();
      if (authEmuHost) {
        const normalizedHost = /^https?:\/\//i.test(authEmuHost)
          ? authEmuHost
          : `http://${authEmuHost}`;
        authMod.connectAuthEmulator(auth, normalizedHost, { disableWarnings: true });
      }
      authEmulatorConnected = true;
    }

    return { app, auth, authMod };
  })().catch((err) => {
    cachedAuthServicesPromise = null;
    throw err;
  });

  return cachedAuthServicesPromise;
}

async function getCloudFirestoreServices() {
  if (!IS_CLOUD_MODE) {
    throw new Error('Firebase client SDK can only be initialized in Cloud Mode (VITE_APP_MODE=cloud).');
  }
  if (cachedFirestoreServicesPromise) {
    return cachedFirestoreServicesPromise;
  }

  cachedFirestoreServicesPromise = (async () => {
    const [app, firestoreMod] = await Promise.all([
      getCloudFirebaseApp(),
      import('firebase/firestore')
    ]);
    const db = firestoreMod.getFirestore(app);

    if (!firestoreEmulatorConnected) {
      const fsEmuRaw = String(import.meta.env.VITE_FIRESTORE_EMULATOR_HOST || '').trim();
      const fsEmu = parseFirestoreEmulatorHost(fsEmuRaw);
      if (fsEmu) {
        firestoreMod.connectFirestoreEmulator(db, fsEmu.host, fsEmu.port);
      }
      firestoreEmulatorConnected = true;
    }

    return { app, db, firestoreMod };
  })().catch((err) => {
    cachedFirestoreServicesPromise = null;
    throw err;
  });

  return cachedFirestoreServicesPromise;
}

export async function getCloudFirebaseAuth() {
  const { auth } = await getCloudAuthServices();
  return auth;
}

export async function createCloudEmailAccount(email, password) {
  const { auth, authMod } = await getCloudAuthServices();
  return authMod.createUserWithEmailAndPassword(auth, email, password);
}

export async function signInCloudEmailAccount(email, password) {
  const { auth, authMod } = await getCloudAuthServices();
  return authMod.signInWithEmailAndPassword(auth, email, password);
}

export async function signInCloudGooglePopup() {
  const { auth, authMod } = await getCloudAuthServices();
  const provider = new authMod.GoogleAuthProvider();
  // UX hint only — exact domain authorization is strictly enforced on the server!
  provider.setCustomParameters({
    hd: 'chitkara.edu.in',
    prompt: 'select_account'
  });
  return authMod.signInWithPopup(auth, provider);
}

export async function sendCloudVerificationLink(firebaseUser) {
  const { auth, authMod } = await getCloudAuthServices();
  const targetUser = firebaseUser || auth.currentUser;
  if (!targetUser) {
    throw new Error('Sign in with your college email and password first to resend the verification link.');
  }
  const settings = buildActionCodeSettings();
  await authMod.sendEmailVerification(targetUser, settings);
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
  const { auth, authMod } = await getCloudAuthServices();
  const settings = buildActionCodeSettings();
  await authMod.sendPasswordResetEmail(auth, email, settings);
}

export async function authenticateCloudRealtimeClient(customToken) {
  if (!customToken) {
    throw new Error('Missing realtime custom authentication token.');
  }
  const { auth, authMod } = await getCloudAuthServices();
  return authMod.signInWithCustomToken(auth, customToken);
}

export async function subscribeToCloudInboxSignal(uid, onSignal, onError) {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) {
    throw new Error('User ID is required for realtime inbox subscription.');
  }
  const { db, firestoreMod } = await getCloudFirestoreServices();
  const signalRef = firestoreMod.doc(db, 'users', cleanUid, 'chatSignals', 'inbox');
  const unsubscribe = firestoreMod.onSnapshot(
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
  if (!IS_CLOUD_MODE || !hasFirebaseLoaded() || !cachedAuthServicesPromise) return;
  try {
    const { auth, authMod } = await cachedAuthServicesPromise;
    await authMod.signOut(auth);
  } catch {
    // Non-fatal client cleanup
  }
}
