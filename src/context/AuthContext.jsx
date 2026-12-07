import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { authApi } from '../api/authApi.js';
import { getTable } from '../api/db.js';
import { SEEDED_USERS } from '../lib/mockUsers.js';
import { isAdmin as checkIsAdmin } from '../lib/permissions.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { AuthContext } from './authContextState.js';

const SESSION_KEY = 'unimart_active_session_user_v1';

function isValidSessionUser(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  if (typeof candidate.email !== 'string') return false;
  const email = candidate.email.trim().toLowerCase();
  if (!email.endsWith('@chitkara.edu.in')) return false;
  if (candidate.role !== 'student' && candidate.role !== 'admin') return false;

  const dbUsers = getTable('users');
  const dbMatch = Array.isArray(dbUsers)
    ? dbUsers.find((u) => u && u.id === candidate.id && u.email?.toLowerCase() === email)
    : null;
  if (dbMatch) {
    return dbMatch.role === candidate.role;
  }

  const seededMatch = SEEDED_USERS.find((u) => u.id === candidate.id && u.email?.toLowerCase() === email);
  if (seededMatch) {
    return seededMatch.role === candidate.role;
  }

  return false;
}

function readStoredSessionUser() {
  try {
    const raw =
      (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(SESSION_KEY)) ||
      (typeof localStorage !== 'undefined' && localStorage.getItem(SESSION_KEY));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (isValidSessionUser(parsed)) {
      const { password: _p, password_hash: _ph, ...safeUser } = parsed;
      return safeUser;
    }
    try {
      localStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // ignore storage errors
    }
  } catch {
    // Ignore storage access errors
  }
  return null;
}

function resolveUserFromQuery(search) {
  if (!IS_DEMO_MODE || !search) return { hasAsParam: false, user: null };
  const params = new URLSearchParams(search);
  if (!params.has('as')) return { hasAsParam: false, user: null };
  const asParam = params.get('as');
  if (!asParam || asParam === 'guest') return { hasAsParam: true, user: null };

  let match = null;
  if (asParam === 'admin') match = SEEDED_USERS[0];
  else if (asParam === 'satkar') match = SEEDED_USERS[1];
  else if (asParam === 'priya') match = SEEDED_USERS[2];
  else match = SEEDED_USERS.find((u) => u.id === asParam || u.email === asParam) || null;

  if (!match) return { hasAsParam: true, user: null };
  const { password: _p, password_hash: _ph, ...safeUser } = match;
  return { hasAsParam: true, user: safeUser };
}

export function AuthProvider({ children }) {
  // In demo mode, ?as= overrides stored session; otherwise restore validated session
  const [user, setUser] = useState(() => {
    try {
      if (typeof window !== 'undefined' && window.location.search) {
        const queryResolved = resolveUserFromQuery(window.location.search);
        if (queryResolved.hasAsParam) {
          authApi.setCurrentUser(queryResolved.user, true);
          return queryResolved.user;
        }
      }
      return readStoredSessionUser();
    } catch {
      return null;
    }
  });

  const [loading, setLoading] = useState(false);
  const authMutationVersionRef = useRef(0);

  useEffect(() => {
    let mounted = true;
    const mountVersion = authMutationVersionRef.current;

    if (typeof window !== 'undefined' && window.location.search) {
      const queryResolved = resolveUserFromQuery(window.location.search);
      if (queryResolved.hasAsParam) {
        authApi.setCurrentUser(queryResolved.user, true);
        return () => {
          mounted = false;
        };
      }
    }

    authApi.getCurrentUser().then((res) => {
      if (mounted && authMutationVersionRef.current === mountVersion) {
        if (res?.data && isValidSessionUser(res.data)) {
          const { password: _p, password_hash: _ph, ...safeUser } = res.data;
          setUser(safeUser);
        } else if (res?.data) {
          authApi.setCurrentUser(null);
          setUser(null);
        }
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Synchronize sign-in and sign-out across browser tabs via storage events
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleStorage = (e) => {
      if (e.key !== SESSION_KEY && e.key !== null) return;
      authMutationVersionRef.current += 1;
      setUser(readStoredSessionUser());
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const login = useCallback(async (credentialsOrUser, options = {}) => {
    authMutationVersionRef.current += 1;
    const remember = options?.remember !== false;
    setLoading(true);
    try {
      // If full user object passed directly (e.g. from Google SSO or seed user)
      if (credentialsOrUser && credentialsOrUser.email && !credentialsOrUser.password) {
        const { password: _p, password_hash: _ph, ...safeUser } = credentialsOrUser;
        if (!isValidSessionUser(safeUser)) {
          throw new Error('Invalid @chitkara.edu.in account session.');
        }
        authApi.setCurrentUser(safeUser, remember);
        setUser(safeUser);
        return safeUser;
      }
      // If credentials object passed { email, password }
      const res = await authApi.login(credentialsOrUser);
      authApi.setCurrentUser(res.data, remember);
      setUser(res.data);
      return res.data;
    } finally {
      setLoading(false);
    }
  }, []);

  const register = useCallback(async (userData, options = {}) => {
    authMutationVersionRef.current += 1;
    const remember = options?.remember !== false;
    setLoading(true);
    try {
      const res = await authApi.register(userData);
      authApi.setCurrentUser(res.data, remember);
      setUser(res.data);
      return res.data;
    } finally {
      setLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      await authApi.logout();
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const switchAccount = useCallback(
    (accountKey) => {
      authMutationVersionRef.current += 1;
      if (accountKey === 'guest' || accountKey === null) {
        logout();
        return;
      }
      if (!IS_DEMO_MODE) return;
      const found = SEEDED_USERS.find(
        (u) => u.id === accountKey || u.email === accountKey
      );
      if (found) {
        const { password: _p, ...safeFound } = found;
        authApi.setCurrentUser(safeFound, true);
        setUser(safeFound);
      }
    },
    [logout]
  );

  const authValue = useMemo(
    () => ({
      user,
      loading,
      role: user?.role || 'guest',
      isAdmin: checkIsAdmin(user),
      login,
      register,
      logout,
      switchAccount,
      seededUsers: IS_DEMO_MODE ? SEEDED_USERS : []
    }),
    [user, loading, login, register, logout, switchAccount]
  );

  return (
    <AuthContext.Provider value={authValue}>
      {children}
    </AuthContext.Provider>
  );
}
