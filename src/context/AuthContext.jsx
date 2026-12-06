import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { authApi } from '../api/authApi.js';
import { SEEDED_USERS } from '../lib/mockUsers.js';
import { isAdmin as checkIsAdmin } from '../lib/permissions.js';
import { AuthContext } from './authContextState.js';

function resolveUserFromQuery(search) {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const asParam = params.get('as');
  if (!asParam || asParam === 'guest') return null;

  let match = null;
  if (asParam === 'admin') match = SEEDED_USERS[0];
  else if (asParam === 'satkar') match = SEEDED_USERS[1];
  else if (asParam === 'priya') match = SEEDED_USERS[2];
  else match = SEEDED_USERS.find((u) => u.id === asParam || u.email === asParam) || null;

  if (!match) return null;
  const { password: _p, ...safeUser } = match;
  return safeUser;
}

export function AuthProvider({ children }) {
  // First check localStorage session, then URL query param for quick debug, or null
  const [user, setUser] = useState(() => {
    try {
      const raw = localStorage.getItem('unimart_active_session_user_v1');
      if (raw) return JSON.parse(raw);

      if (typeof window !== 'undefined' && window.location.search) {
        return resolveUserFromQuery(window.location.search);
      }
      // Swallow corrupted localStorage JSON gracefully
    } catch {
      // Ignore storage access errors
    }
    return null;
  });

  const [loading, setLoading] = useState(false);
  const authMutationVersionRef = useRef(0);

  useEffect(() => {
    let mounted = true;
    const mountVersion = authMutationVersionRef.current;

    try {
      const raw = localStorage.getItem('unimart_active_session_user_v1');
      if (!raw && typeof window !== 'undefined' && window.location.search) {
        const querySeedUser = resolveUserFromQuery(window.location.search);
        if (querySeedUser) {
          authApi.setCurrentUser(querySeedUser);
          return () => {
            mounted = false;
          };
        }
      }
    } catch {
      // Ignore storage access errors
    }

    authApi.getCurrentUser().then((res) => {
      if (
        mounted &&
        authMutationVersionRef.current === mountVersion &&
        res?.data
      ) {
        setUser(res.data);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const login = useCallback(async (credentialsOrUser) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      // If full user object passed directly (e.g. from Google SSO or seed user)
      if (credentialsOrUser && credentialsOrUser.email && !credentialsOrUser.password) {
        authApi.setCurrentUser(credentialsOrUser);
        setUser(credentialsOrUser);
        return credentialsOrUser;
      }
      // If credentials object passed { email, password }
      const res = await authApi.login(credentialsOrUser);
      setUser(res.data);
      return res.data;
    } finally {
      setLoading(false);
    }
  }, []);

  const register = useCallback(async (userData) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      const res = await authApi.register(userData);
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
      const found = SEEDED_USERS.find(
        (u) => u.id === accountKey || u.email === accountKey
      );
      if (found) {
        const { password: _p, ...safeFound } = found;
        authApi.setCurrentUser(safeFound);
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
      seededUsers: SEEDED_USERS
    }),
    [user, loading, login, register, logout, switchAccount]
  );

  return (
    <AuthContext.Provider value={authValue}>
      {children}
    </AuthContext.Provider>
  );
}
