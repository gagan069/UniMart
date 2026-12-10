// src/api/authApi.js
/**
 * UNIMART Auth API
 * - Production / Ordinary build (!IS_DEMO_MODE): Genuine Java HttpServer + MySQL endpoints (/api/auth/*)
 *   using HTTP-only session cookies and CSRF headers. Zero localStorage auth fallback.
 * - Demo Mode (IS_DEMO_MODE === true): Preserves legacy browser-local simulated accounts for UI/demo regression.
 */

import { getTable, setTable, delay } from './db.js';
import { IS_DEMO_MODE, IS_PUBLIC_SHOWCASE } from '../lib/demoMode.js';

const SESSION_KEY = 'unimart_active_session_user_v1';

export class AuthApiError extends Error {
  constructor(message, { status = 0, code = null, retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'AuthApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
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
        retryAfterSeconds: retryAfter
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

export const authApi = IS_DEMO_MODE ? demoAuthApi : backendAuthApi;
export default authApi;
