// src/api/authApi.js
/**
 * UNIMART Auth API (Fake REST API layer)
 * 
 * Enforces Chitkara University email constraint (@chitkara.edu.in)
 * and provides async methods with ~300ms network delay.
 */

import { getTable, setTable, delay } from './db.js';

const SESSION_KEY = 'unimart_active_session_user_v1';

export const authApi = {
  /**
   * Log in user with Chitkara email and password
   */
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

    // Strip password_hash before returning user to client
    const { password_hash: _hash, ...safeUser } = matchedUser;
    authApi.setCurrentUser(safeUser, true);
    return { data: safeUser, message: 'Login successful' };
  },

  /**
   * Register a new student account
   */
  async register({ name, email, student_id, password }) {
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
    const emailExists = users.some((u) => u.email.toLowerCase() === normalizedEmail);
    if (emailExists) {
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
      role: 'student', // All public registrations are student accounts
      created_at: new Date().toISOString()
    };

    users.push(newUser);
    setTable('users', users);

    const { password_hash: _newUserHash, ...safeUser } = newUser;
    authApi.setCurrentUser(safeUser);
    return { data: safeUser, message: 'Student registration successful' };
  },

  /**
   * Persist or update an authenticated Google OAuth student profile
   */
  upsertGoogleUser(profile) {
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

  /**
   * Retrieve currently authenticated session user
   */
  async getCurrentUser() {
    await delay(150);
    try {
      const sessionRaw = sessionStorage.getItem(SESSION_KEY);
      if (sessionRaw) return { data: JSON.parse(sessionRaw) };
      const localRaw = localStorage.getItem(SESSION_KEY);
      if (localRaw) return { data: JSON.parse(localRaw) };
    } catch (_e) {}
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
    } catch (_e) {}
  },

  /**
   * End session
   */
  async logout() {
    await delay(200);
    authApi.setCurrentUser(null);
    return { success: true, message: 'Logged out successfully' };
  },

  /**
   * Get all seeded users (for demo account selector)
   */
  async getSeedUsers() {
    await delay(100);
    const users = getTable('users') || [];
    return {
      data: users.map(({ password_hash: _seedHash, ...safeUser }) => safeUser)
    };
  }
};

export default authApi;
