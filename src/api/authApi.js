// src/api/authApi.js
/**
 * UNIMART Auth API
 * - Ordinary Backend Mode (!IS_DEMO_MODE && !IS_CLOUD_MODE): Genuine Java HttpServer + MySQL endpoints (/api/auth/*)
 *   using HTTP-only session cookies and CSRF headers. Zero localStorage auth fallback.
 * - Cloud Mode (IS_CLOUD_MODE === true): Genuine Firebase Authentication (lazy-loaded in-memory Web SDK)
 *   bridged to Vercel serverless endpoints (/api/auth/*) issuing HTTP-only Firebase session cookies.
 * - Demo Mode (IS_DEMO_MODE === true): Preserves legacy browser-local simulated accounts for UI/demo regression.
 */

import { getTable, setTable, delay } from './db.js';
import { IS_DEMO_MODE, IS_PUBLIC_SHOWCASE, IS_CLOUD_MODE } from '../lib/demoMode.js';

const SESSION_KEY = 'unimart_active_session_user_v1';

export class AuthApiError extends Error {
  constructor(message, { status = 0, code = null, retryAfterSeconds = null, details = null } = {}) {
    super(message);
    this.name = 'AuthApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
  }
}

async function requestAuthJson(url, { method = 'GET', body } = {}) {
  const headers = {
    Accept: 'application/json',
    'X-Requested-With': 'UniMart'
  };
  const init = {
    method,
    credentials: 'same-origin',
    headers
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new AuthApiError('Cannot reach the UniMart authentication server. Check that the Java backend is running.', {
      status: 0,
      code: 'NETWORK_UNAVAILABLE'
    });
  }

  let payload = null;
  try {
    const text = await response.text();
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const retryHeader = response.headers.get('Retry-After');
    const retryAfter =
      payload?.retryAfterSeconds ??
      (retryHeader && /^\d+$/.test(retryHeader.trim()) ? Number(retryHeader.trim()) : null);
    throw new AuthApiError(
      payload?.message || `Authentication request failed (HTTP ${response.status}).`,
      {
        status: response.status,
        code: payload?.code || null,
        retryAfterSeconds: retryAfter,
        details: payload
      }
    );
  }

  return payload;
}

const backendAuthApi = {
  async getConfig() {
    return requestAuthJson('/api/auth/config', { method: 'GET' });
  },

  async getSession() {
    return requestAuthJson('/api/auth/session', { method: 'GET' });
  },

  async getCurrentUser() {
    try {
      const payload = await requestAuthJson('/api/auth/me', { method: 'GET' });
      return { data: payload?.user || null };
    } catch (err) {
      if (err instanceof AuthApiError && (err.status === 401 || err.status === 403)) {
        return { data: null };
      }
      throw err;
    }
  },

  async register({ name, email, student_id, department, password }) {
    const payload = await requestAuthJson('/api/auth/register', {
      method: 'POST',
      body: {
        name,
        email,
        student_id,
        department,
        password
      }
    });
    return {
      data: payload.user,
      verificationRequired: Boolean(payload.verificationRequired),
      verificationEmailSent: Boolean(payload.verificationEmailSent),
      deliveryStatus: payload.deliveryStatus || 'unknown',
      message: payload.message
    };
  },

  async verifyEmail({ email, otp, rememberMe = true }) {
    const payload = await requestAuthJson('/api/auth/email/verify', {
      method: 'POST',
      body: { email, otp, rememberMe }
    });
    return {
      verified: Boolean(payload?.verified),
      alreadyVerified: Boolean(payload?.alreadyVerified),
      data: payload?.user || null,
      message: payload?.message || 'Email verified.'
    };
  },

  async resendVerification({ email }) {
    return requestAuthJson('/api/auth/email/resend', {
      method: 'POST',
      body: { email }
    });
  },

  async login({ email, password, rememberMe = false }) {
    const payload = await requestAuthJson('/api/auth/login', {
      method: 'POST',
      body: { email, password, rememberMe: Boolean(rememberMe) }
    });
    return {
      data: payload.user,
      message: payload.message || 'Login successful'
    };
  },

  async logout() {
    await requestAuthJson('/api/auth/logout', { method: 'POST', body: {} });
    return { success: true, message: 'Logged out successfully' };
  },

  async forgotPassword({ email }) {
    return requestAuthJson('/api/auth/password/forgot', {
      method: 'POST',
      body: { email }
    });
  },

  async resetPassword({ email, otp, newPassword }) {
    return requestAuthJson('/api/auth/password/reset', {
      method: 'POST',
      body: { email, otp, newPassword }
    });
  },

  async loginWithGoogle({ credential, rememberMe = false }) {
    const payload = await requestAuthJson('/api/auth/google', {
      method: 'POST',
      body: { credential, rememberMe: Boolean(rememberMe) }
    });
    return {
      data: payload.user,
      message: payload.message || 'Signed in with Google.'
    };
  },

  setCurrentUser() {
    // Session authority lives strictly on the Java/MySQL server via HTTP-only cookies.
  },

  upsertGoogleUser() {
    throw new AuthApiError(
      'Google Sign-In must be verified by the backend server.',
      { status: 501, code: 'GOOGLE_AUTH_UNCONFIGURED' }
    );
  },

  async getSeedUsers() {
    return { data: [] };
  }
};

const demoAuthApi = {
  async getConfig() {
    return {
      emailDeliveryConfigured: false,
      googleAuthConfigured: !IS_PUBLIC_SHOWCASE,
      publicShowcase: IS_PUBLIC_SHOWCASE,
      passwordMinLength: 6
    };
  },

  async getSession() {
    const current = await demoAuthApi.getCurrentUser();
    return {
      authenticated: Boolean(current.data),
      user: current.data,
      config: await demoAuthApi.getConfig()
    };
  },

  async login({ email, password }) {
    await delay(300);
    const normalizedEmail = (email || '').trim().toLowerCase();

    if (!normalizedEmail.endsWith('@chitkara.edu.in')) {
      throw new Error('Only @chitkara.edu.in email addresses are permitted on UniMart.');
    }

    const users = getTable('users') || [];
    const matchedUser = users.find(
      (u) => u.email.toLowerCase() === normalizedEmail && u.password_hash === password
    );

    if (!matchedUser) {
      throw new Error('Invalid email or password. Please check your Chitkara credentials.');
    }

    const { password_hash: _hash, ...safeUser } = matchedUser;
    demoAuthApi.setCurrentUser(safeUser, true);
    return { data: safeUser, message: 'Login successful' };
  },

  async register({ name, email, student_id, password }) {
    if (IS_PUBLIC_SHOWCASE) {
      throw new AuthApiError(
        'Public showcase uses seeded demo accounts only. Choose Student A, Student B, or Admin to sign in.',
        { status: 403, code: 'PUBLIC_SHOWCASE_DISABLED' }
      );
    }
    await delay(300);
    const trimmedName = (name || '').trim();
    const normalizedEmail = (email || '').trim().toLowerCase();
    const trimmedStudentId = (student_id || '').trim();
    const rawPassword = typeof password === 'string' ? password : '';

    if (trimmedName.length < 2 || trimmedName.length > 60) {
      throw new Error('Full Name must be between 2 and 60 characters.');
    }
    const lowerName = trimmedName.toLowerCase();
    if (lowerName === 'admin' || lowerName === 'campus admin' || lowerName === 'administrator') {
      throw new Error('That display name is reserved for campus administrators.');
    }

    if (!/^[a-z0-9][a-z0-9._-]*@chitkara\.edu\.in$/.test(normalizedEmail)) {
      throw new Error('Enter a valid Chitkara email address ending in @chitkara.edu.in.');
    }

    if (!/^\d{4,15}$/.test(trimmedStudentId)) {
      throw new Error('Student ID must be 4 to 15 digits (numbers only).');
    }

    if (rawPassword.trim().length < 6) {
      throw new Error('Password must contain at least 6 non-space characters.');
    }

    const users = getTable('users') || [];
    if (users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
      throw new Error('An account with this Chitkara email address already exists.');
    }

    if (users.some((u) => u.student_id && u.student_id.toLowerCase() === trimmedStudentId.toLowerCase())) {
      throw new Error('An account with this Student ID already exists.');
    }

    const newUser = {
      id: `student_${Date.now()}`,
      name: trimmedName,
      email: normalizedEmail,
      student_id: trimmedStudentId,
      password_hash: rawPassword,
      role: 'student',
      created_at: new Date().toISOString()
    };

    users.push(newUser);
    setTable('users', users);

    const { password_hash: _newUserHash, ...safeUser } = newUser;
    demoAuthApi.setCurrentUser(safeUser);
    return { data: safeUser, verificationRequired: false, message: 'Student registration successful' };
  },

  upsertGoogleUser(profile) {
    if (IS_PUBLIC_SHOWCASE) {
      throw new Error('Google Sign-In is disabled in the public demo showcase.');
    }
    const normalizedEmail = (profile?.email || '').trim().toLowerCase();
    if (!normalizedEmail.endsWith('@chitkara.edu.in')) {
      throw new Error('Only official @chitkara.edu.in Google accounts are permitted on UniMart.');
    }

    const users = getTable('users') || [];
    const existingIdx = users.findIndex((u) => u.email?.toLowerCase() === normalizedEmail);
    let storedUser;

    if (existingIdx !== -1) {
      storedUser = {
        ...users[existingIdx],
        name: users[existingIdx].name || profile.name || normalizedEmail.split('@')[0],
        avatar: profile.picture || users[existingIdx].avatar,
        isGoogleUser: true
      };
      users[existingIdx] = storedUser;
    } else {
      storedUser = {
        id: `google_${profile.sub || Date.now()}`,
        name: profile.name || normalizedEmail.split('@')[0],
        email: normalizedEmail,
        student_id: normalizedEmail.split('@')[0].toUpperCase(),
        password_hash: null,
        role: 'student',
        department: null,
        avatar: profile.picture || null,
        isGoogleUser: true,
        created_at: new Date().toISOString()
      };
      users.push(storedUser);
    }

    setTable('users', users);
    const { password_hash: _hash, password: _pw, ...safeUser } = storedUser;
    return safeUser;
  },

  async getCurrentUser() {
    await delay(150);
    try {
      const sessionRaw = sessionStorage.getItem(SESSION_KEY);
      if (sessionRaw) return { data: JSON.parse(sessionRaw) };
      const localRaw = localStorage.getItem(SESSION_KEY);
      if (localRaw) return { data: JSON.parse(localRaw) };
    } catch {
      // ignore storage access errors
    }
    return { data: null };
  },

  setCurrentUser(user, remember = true) {
    try {
      if (user) {
        const serialized = JSON.stringify(user);
        if (remember) {
          localStorage.setItem(SESSION_KEY, serialized);
          sessionStorage.removeItem(SESSION_KEY);
        } else {
          sessionStorage.setItem(SESSION_KEY, serialized);
          localStorage.removeItem(SESSION_KEY);
        }
      } else {
        localStorage.removeItem(SESSION_KEY);
        sessionStorage.removeItem(SESSION_KEY);
      }
    } catch {
      // ignore storage errors
    }
  },

  async logout() {
    await delay(200);
    demoAuthApi.setCurrentUser(null);
    return { success: true, message: 'Logged out successfully' };
  },

  async getSeedUsers() {
    await delay(100);
    const users = getTable('users') || [];
    return {
      data: users.map(({ password_hash: _seedHash, ...safeUser }) => safeUser)
    };
  }
};

function mapFirebaseAuthError(err, fallback = 'Authentication failed. Please try again.') {
  if (err instanceof AuthApiError) return err;
  const code = err?.code || '';
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return new AuthApiError('Invalid email or password. Please check your Chitkara credentials.', {
      status: 401,
      code: 'INVALID_CREDENTIALS'
    });
  }
  if (code === 'auth/email-already-in-use') {
    return new AuthApiError('An account with this Chitkara email address already exists.', {
      status: 409,
      code: 'EMAIL_EXISTS'
    });
  }
  if (code === 'auth/weak-password') {
    return new AuthApiError('Password must contain at least 8 non-space characters.', {
      status: 400,
      code: 'WEAK_PASSWORD'
    });
  }
  if (code === 'auth/user-disabled') {
    return new AuthApiError('Your account has been suspended by campus administration.', {
      status: 403,
      code: 'ACCOUNT_SUSPENDED'
    });
  }
  if (code === 'auth/too-many-requests') {
    return new AuthApiError('Too many attempts. Please wait a few minutes before trying again.', {
      status: 429,
      code: 'RATE_LIMITED',
      retryAfterSeconds: 60
    });
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return new AuthApiError('Google Sign-In was cancelled.', {
      status: 400,
      code: 'GOOGLE_CANCELLED'
    });
  }
  if (code === 'auth/network-request-failed') {
    return new AuthApiError('Unable to reach Firebase Authentication. Check your internet connection.', {
      status: 0,
      code: 'NETWORK_UNAVAILABLE'
    });
  }
  return new AuthApiError(err?.message || fallback, { status: 400, code: code || 'FIREBASE_AUTH_ERROR' });
}

async function loadFirebaseClient() {
  return import('../lib/firebaseClient.js');
}

const cloudAuthApi = {
  async getConfig() {
    return requestAuthJson('/api/auth/config', { method: 'GET' });
  },

  async getSession() {
    return requestAuthJson('/api/auth/session', { method: 'GET' });
  },

  async getCurrentUser() {
    return backendAuthApi.getCurrentUser();
  },

  /**
   * Genuine Firebase Auth registration + idempotent server-side student profile creation.
   * Never deletes an established Firebase identity on duplicate Student ID; supports clean recovery
   * if a prior registration was interrupted after Firebase Auth account creation.
   */
  async register({ name, email, student_id, department, password }) {
    const normalizedEmail = (email || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._+-]*@chitkara\.edu\.in$/.test(normalizedEmail)) {
      throw new AuthApiError('Enter a valid Chitkara email address ending in @chitkara.edu.in.', {
        status: 400,
        code: 'INVALID_EMAIL'
      });
    }

    const fb = await loadFirebaseClient();
    let firebaseUser = null;

    try {
      const cred = await fb.createCloudEmailAccount(normalizedEmail, password);
      firebaseUser = cred.user;
    } catch (err) {
      if (err?.code === 'auth/email-already-in-use') {
        // Check whether this belongs to the same student recovering from an interrupted
        // profile creation or correcting a duplicate Student ID.
        try {
          const signInCred = await fb.signInCloudEmailAccount(normalizedEmail, password);
          firebaseUser = signInCred.user;
        } catch {
          throw mapFirebaseAuthError(err);
        }
      } else {
        throw mapFirebaseAuthError(err, 'Unable to create account.');
      }
    }

    const idToken = await firebaseUser.getIdToken(true);
    const payload = await requestAuthJson('/api/auth/register', {
      method: 'POST',
      body: {
        idToken,
        name,
        student_id,
        department,
        createSession: false
      }
    });

    let verificationEmailSent = false;
    let deliveryStatus = 'required';
    let verificationMessage = payload.message;

    if (!firebaseUser.emailVerified) {
      try {
        await fb.sendCloudVerificationLink(firebaseUser);
        verificationEmailSent = true;
        deliveryStatus = 'sent';
        verificationMessage = `Verification link sent to ${normalizedEmail}. Open your university inbox and click the link to activate your account.`;
      } catch (mailErr) {
        verificationEmailSent = false;
        deliveryStatus = mailErr?.code === 'auth/too-many-requests' ? 'rate_limited' : 'failed';
        verificationMessage =
          mailErr?.code === 'auth/too-many-requests'
            ? 'A verification link was recently sent. Check your inbox or wait a moment before resending.'
            : 'Profile saved, but we could not send the verification link right now. Use "Resend verification link" below.';
      }
    }

    return {
      data: payload.user,
      verificationRequired: !firebaseUser.emailVerified,
      verificationMode: 'link',
      verificationEmailSent,
      deliveryStatus,
      message: verificationMessage
    };
  },

  /**
   * Complete student profile for an authenticated Firebase identity (interrupted registration
   * or first-time Google Sign-In) and mint the HttpOnly session cookie if already verified.
   */
  async completeProfile({ name, student_id, department, rememberMe = true }) {
    const fb = await loadFirebaseClient();
    const state = await fb.reloadCloudUserAndGetToken(true);
    if (!state?.idToken) {
      throw new AuthApiError('Please sign in again before completing your student profile.', {
        status: 401,
        code: 'REAUTH_REQUIRED'
      });
    }

    const payload = await requestAuthJson('/api/auth/profile/complete', {
      method: 'POST',
      body: {
        idToken: state.idToken,
        name,
        student_id,
        department,
        createSession: state.emailVerified,
        rememberMe: Boolean(rememberMe)
      }
    });

    if (state.emailVerified && payload.sessionCreated) {
      await fb.signOutCloudClient();
    }

    return {
      data: payload.user,
      sessionCreated: Boolean(payload.sessionCreated),
      verificationRequired: Boolean(payload.verificationRequired),
      verificationMode: 'link',
      message: payload.message
    };
  },

  /**
   * Re-check Firebase emailVerified status after user clicks the verification link,
   * fetch a fresh verified ID token, and exchange it for an HttpOnly session cookie.
   */
  async checkVerificationAndLogin({ rememberMe = true } = {}) {
    const fb = await loadFirebaseClient();
    const state = await fb.reloadCloudUserAndGetToken(true);
    if (!state?.idToken) {
      throw new AuthApiError('Sign in with your college email and password to complete verification.', {
        status: 401,
        code: 'REAUTH_REQUIRED'
      });
    }
    if (!state.emailVerified) {
      throw new AuthApiError(
        'Your email is not verified yet. Open the verification link in your @chitkara.edu.in inbox and try again.',
        { status: 403, code: 'EMAIL_NOT_VERIFIED' }
      );
    }

    const payload = await requestAuthJson('/api/auth/login', {
      method: 'POST',
      body: {
        idToken: state.idToken,
        rememberMe: Boolean(rememberMe)
      }
    });
    await fb.signOutCloudClient();
    return {
      verified: true,
      data: payload.user,
      message: payload.message || 'Email verified. You are now signed in.'
    };
  },

  async verifyEmail({ rememberMe = true } = {}) {
    return cloudAuthApi.checkVerificationAndLogin({ rememberMe });
  },

  async resendVerification({ email, password } = {}) {
    const fb = await loadFirebaseClient();
    try {
      let state = await fb.reloadCloudUserAndGetToken(false);
      if (!state?.user && email && password) {
        const cred = await fb.signInCloudEmailAccount(email.trim().toLowerCase(), password);
        state = { user: cred.user, emailVerified: Boolean(cred.user.emailVerified) };
      }
      if (!state?.user) {
        throw new AuthApiError(
          'Please sign in with your college email and password first so we can securely resend your verification link.',
          { status: 401, code: 'REAUTH_REQUIRED' }
        );
      }
      if (state.emailVerified) {
        return {
          sent: false,
          alreadyVerified: true,
          message: 'Your email is already verified. Click "I\'ve Verified My Email" or sign in.'
        };
      }
      await fb.sendCloudVerificationLink(state.user);
      return {
        sent: true,
        message: `A fresh verification link has been sent to ${state.user.email}.`
      };
    } catch (err) {
      throw mapFirebaseAuthError(err, 'Unable to resend verification link right now.');
    }
  },

  async login({ email, password, rememberMe = false }) {
    const normalizedEmail = (email || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._+-]*@chitkara\.edu\.in$/.test(normalizedEmail)) {
      throw new AuthApiError('Enter a valid Chitkara email address ending in @chitkara.edu.in.', {
        status: 400,
        code: 'INVALID_EMAIL'
      });
    }

    const fb = await loadFirebaseClient();
    let firebaseUser;
    try {
      const cred = await fb.signInCloudEmailAccount(normalizedEmail, password);
      firebaseUser = cred.user;
      await firebaseUser.reload();
    } catch (err) {
      throw mapFirebaseAuthError(err);
    }

    if (!firebaseUser.emailVerified) {
      // Keep user in memory ONLY during the verification screen so Resend / Continue work
      throw new AuthApiError(
        'Please verify your @chitkara.edu.in email via the link sent to your inbox before signing in.',
        { status: 403, code: 'EMAIL_NOT_VERIFIED' }
      );
    }

    const idToken = await firebaseUser.getIdToken(true);
    try {
      const payload = await requestAuthJson('/api/auth/login', {
        method: 'POST',
        body: {
          idToken,
          rememberMe: Boolean(rememberMe)
        }
      });
      await fb.signOutCloudClient();
      return {
        data: payload.user,
        message: payload.message || 'Login successful'
      };
    } catch (err) {
      if (err instanceof AuthApiError && err.code === 'PROFILE_INCOMPLETE') {
        // Keep in-memory Firebase user so the student can complete their profile immediately
        throw err;
      }
      await fb.signOutCloudClient();
      throw err;
    }
  },

  async loginWithGoogle({ rememberMe = false } = {}) {
    const fb = await loadFirebaseClient();
    let firebaseUser;
    try {
      const cred = await fb.signInCloudGooglePopup();
      firebaseUser = cred.user;
      await firebaseUser.reload();
    } catch (err) {
      throw mapFirebaseAuthError(err, 'Google Sign-In failed.');
    }

    const email = (firebaseUser.email || '').trim().toLowerCase();
    if (!email.endsWith('@chitkara.edu.in')) {
      await fb.signOutCloudClient();
      throw new AuthApiError('Only official @chitkara.edu.in Google accounts are permitted on UniMart.', {
        status: 403,
        code: 'INVALID_EMAIL_DOMAIN'
      });
    }

    const idToken = await firebaseUser.getIdToken(true);
    try {
      const payload = await requestAuthJson('/api/auth/google', {
        method: 'POST',
        body: {
          idToken,
          rememberMe: Boolean(rememberMe)
        }
      });
      await fb.signOutCloudClient();
      return {
        data: payload.user,
        message: payload.message || 'Signed in with Google.'
      };
    } catch (err) {
      if (err instanceof AuthApiError && err.code === 'PROFILE_INCOMPLETE') {
        // First-time Google user MUST complete required student identity fields
        throw err;
      }
      await fb.signOutCloudClient();
      throw err;
    }
  },

  async forgotPassword({ email }) {
    const normalizedEmail = (email || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._+-]*@chitkara\.edu\.in$/.test(normalizedEmail)) {
      throw new AuthApiError('Enter a valid Chitkara email address ending in @chitkara.edu.in.', {
        status: 400,
        code: 'INVALID_EMAIL'
      });
    }

    const fb = await loadFirebaseClient();
    try {
      await fb.sendCloudPasswordResetLink(normalizedEmail);
    } catch (err) {
      // Never leak whether an account exists (anti-enumeration)
      if (err?.code === 'auth/too-many-requests' || err?.code === 'auth/network-request-failed') {
        throw mapFirebaseAuthError(err);
      }
    }
    return {
      sent: true,
      passwordResetMode: 'link',
      message: 'If an active @chitkara.edu.in account exists for this email, a password reset link has been sent to your inbox.'
    };
  },

  async resetPassword() {
    throw new AuthApiError(
      'Open the password reset link sent to your @chitkara.edu.in inbox to choose a new password.',
      { status: 400, code: 'FIREBASE_LINK_FLOW_REQUIRED' }
    );
  },

  async logout({ allDevices = false } = {}) {
    const fb = await loadFirebaseClient();
    try {
      await requestAuthJson('/api/auth/logout', {
        method: 'POST',
        body: { allDevices: Boolean(allDevices) }
      });
    } finally {
      await fb.signOutCloudClient();
    }
    return {
      success: true,
      scope: allDevices ? 'all_devices' : 'current_browser',
      message: allDevices ? 'Signed out from all devices.' : 'Logged out successfully'
    };
  },

  setCurrentUser() {
    // Session authority lives strictly on the Cloud server via HttpOnly Firebase session cookies.
  },

  upsertGoogleUser() {
    throw new AuthApiError('Google Sign-In must be verified by the server.', {
      status: 403,
      code: 'GOOGLE_SERVER_VERIFICATION_REQUIRED'
    });
  },

  async getSeedUsers() {
    return { data: [] };
  }
};

export const authApi = IS_DEMO_MODE ? demoAuthApi : IS_CLOUD_MODE ? cloudAuthApi : backendAuthApi;
export default authApi;
