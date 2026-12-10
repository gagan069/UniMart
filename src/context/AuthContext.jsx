import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { authApi } from '../api/authApi.js';
import { getTable } from '../api/db.js';
import { SEEDED_USERS } from '../lib/mockUsers.js';
import { isAdmin as checkIsAdmin, canUseDualMode } from '../lib/permissions.js';
import { getAccountKey, readWorkspaceMode, writeWorkspaceMode } from '../lib/accountStorage.js';
import { IS_DEMO_MODE, IS_CLOUD_MODE, APP_MODE } from '../lib/demoMode.js';
import { AuthContext } from './authContextState.js';

const DEMO_SESSION_KEY = 'unimart_active_session_user_v1';
const BACKEND_SYNC_CHANNEL = IS_CLOUD_MODE ? 'unimart_cloud_auth_sync_v1' : 'unimart_auth_sync_v1';
const BACKEND_SYNC_PING_KEY = IS_CLOUD_MODE ? 'unimart_cloud_auth_ping_v1' : 'unimart_auth_ping_v1';
const DEFAULT_BACKEND_CONFIG = {
  authProvider: IS_CLOUD_MODE ? 'firebase' : 'local',
  verificationMode: IS_CLOUD_MODE ? 'link' : 'otp',
  passwordResetMode: IS_CLOUD_MODE ? 'link' : 'otp',
  emailDeliveryConfigured: IS_CLOUD_MODE,
  googleAuthConfigured: false,
  passwordMinLength: 8
};

function clearLegacyDemoSessionStorage() {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(DEMO_SESSION_KEY);
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(DEMO_SESSION_KEY);
  } catch {
    // ignore storage errors
  }
}

function isValidDemoSessionUser(candidate) {
  if (!IS_DEMO_MODE || !candidate || typeof candidate !== 'object') return false;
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

function readStoredDemoUser() {
  if (!IS_DEMO_MODE) return null;
  try {
    const raw =
      (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(DEMO_SESSION_KEY)) ||
      (typeof localStorage !== 'undefined' && localStorage.getItem(DEMO_SESSION_KEY));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (isValidDemoSessionUser(parsed)) {
      const { password: _p, password_hash: _ph, ...safeUser } = parsed;
      return safeUser;
    }
    clearLegacyDemoSessionStorage();
  } catch {
    // ignore storage errors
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

function broadcastBackendAuthChange(eventType) {
  if (IS_DEMO_MODE || typeof window === 'undefined') return;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(BACKEND_SYNC_CHANNEL);
      ch.postMessage({ type: eventType, at: Date.now() });
      ch.close();
    }
  } catch {
    // ignore BroadcastChannel failures
  }
  try {
    localStorage.setItem(BACKEND_SYNC_PING_KEY, String(Date.now()));
  } catch {
    // ignore storage failures
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    if (!IS_DEMO_MODE) {
      clearLegacyDemoSessionStorage();
      return null;
    }
    try {
      if (typeof window !== 'undefined' && window.location.search) {
        const queryResolved = resolveUserFromQuery(window.location.search);
        if (queryResolved.hasAsParam) {
          authApi.setCurrentUser(queryResolved.user, true);
          return queryResolved.user;
        }
      }
      return readStoredDemoUser();
    } catch {
      return null;
    }
  });

  const [loading, setLoading] = useState(!IS_DEMO_MODE);
  const [authStatus, setAuthStatus] = useState(IS_DEMO_MODE ? (user ? 'authenticated' : 'unauthenticated') : 'loading');
  const [authError, setAuthError] = useState(null);
  const [authConfig, setAuthConfig] = useState(
    IS_DEMO_MODE
      ? { emailDeliveryConfigured: false, googleAuthConfigured: true, passwordMinLength: 6 }
      : DEFAULT_BACKEND_CONFIG
  );

  const authMutationVersionRef = useRef(0);
  const lastSyncRef = useRef(0);
  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const setStableUser = useCallback((nextUser) => {
    setUser((prev) => {
      if (!prev && !nextUser) return prev;
      if (
        prev &&
        nextUser &&
        String(prev.id) === String(nextUser.id) &&
        prev.name === nextUser.name &&
        prev.email === nextUser.email &&
        prev.role === nextUser.role &&
        prev.account_status === nextUser.account_status &&
        prev.student_id === nextUser.student_id &&
        prev.department === nextUser.department &&
        Boolean(prev.emailVerified) === Boolean(nextUser.emailVerified) &&
        Boolean(prev.canUseStudentMode ?? prev.can_use_student_mode) ===
          Boolean(nextUser.canUseStudentMode ?? nextUser.can_use_student_mode)
      ) {
        return prev;
      }
      return nextUser;
    });
  }, []);

  const refreshBackendSession = useCallback(async ({ silent = false } = {}) => {
    if (IS_DEMO_MODE) return userRef.current;
    const reqVersion = authMutationVersionRef.current;
    if (!silent) {
      setLoading(true);
    }
    try {
      const sessionPayload = await authApi.getSession();
      if (authMutationVersionRef.current !== reqVersion) {
        return null;
      }
      if (sessionPayload?.config) {
        setAuthConfig({
          authProvider: sessionPayload.config.authProvider || (IS_CLOUD_MODE ? 'firebase' : 'local'),
          verificationMode: sessionPayload.config.verificationMode || (IS_CLOUD_MODE ? 'link' : 'otp'),
          passwordResetMode: sessionPayload.config.passwordResetMode || (IS_CLOUD_MODE ? 'link' : 'otp'),
          emailDeliveryConfigured: Boolean(sessionPayload.config.emailDeliveryConfigured),
          googleAuthConfigured: Boolean(sessionPayload.config.googleAuthConfigured),
          passwordMinLength: Number(sessionPayload.config.passwordMinLength) || 8
        });
      }
      if (sessionPayload?.authenticated && sessionPayload?.user) {
        setStableUser(sessionPayload.user);
        setAuthStatus('authenticated');
        setAuthError(null);
        return sessionPayload.user;
      }
      setStableUser(null);
      setAuthStatus('unauthenticated');
      setAuthError(null);
      return null;
    } catch (err) {
      if (authMutationVersionRef.current !== reqVersion) {
        return null;
      }
      setStableUser(null);
      setAuthStatus('unavailable');
      setAuthError(err?.message || 'Unable to verify session with authentication server.');
      return null;
    } finally {
      if (authMutationVersionRef.current === reqVersion) {
        setLoading(false);
      }
    }
  }, [setStableUser]);

  useEffect(() => {
    let mounted = true;
    const mountVersion = authMutationVersionRef.current;

    if (!IS_DEMO_MODE) {
      lastSyncRef.current = Date.now();
      authApi
        .getSession()
        .then((sessionPayload) => {
          if (!mounted || authMutationVersionRef.current !== mountVersion) return;
          if (sessionPayload?.config) {
            setAuthConfig({
              authProvider: sessionPayload.config.authProvider || (IS_CLOUD_MODE ? 'firebase' : 'local'),
              verificationMode: sessionPayload.config.verificationMode || (IS_CLOUD_MODE ? 'link' : 'otp'),
              passwordResetMode: sessionPayload.config.passwordResetMode || (IS_CLOUD_MODE ? 'link' : 'otp'),
              emailDeliveryConfigured: Boolean(sessionPayload.config.emailDeliveryConfigured),
              googleAuthConfigured: Boolean(sessionPayload.config.googleAuthConfigured),
              passwordMinLength: Number(sessionPayload.config.passwordMinLength) || 8
            });
          }
          if (sessionPayload?.authenticated && sessionPayload?.user) {
            setUser(sessionPayload.user);
            setAuthStatus('authenticated');
            setAuthError(null);
          } else {
            setUser(null);
            setAuthStatus('unauthenticated');
            setAuthError(null);
          }
        })
        .catch((err) => {
          if (!mounted || authMutationVersionRef.current !== mountVersion) return;
          setUser(null);
          setAuthStatus('unavailable');
          setAuthError(err?.message || 'Unable to verify session with authentication server.');
        })
        .finally(() => {
          if (mounted && authMutationVersionRef.current === mountVersion) {
            setLoading(false);
          }
        });
      return () => {
        mounted = false;
      };
    }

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
        if (res?.data && isValidDemoSessionUser(res.data)) {
          const { password: _p, password_hash: _ph, ...safeUser } = res.data;
          setUser(safeUser);
          setAuthStatus('authenticated');
        } else if (res?.data) {
          authApi.setCurrentUser(null);
          setUser(null);
          setAuthStatus('unauthenticated');
        }
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Cross-tab synchronization
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    if (IS_DEMO_MODE) {
      const handleStorage = (e) => {
        if (e.key !== DEMO_SESSION_KEY && e.key !== null) return;
        authMutationVersionRef.current += 1;
        const nextUser = readStoredDemoUser();
        setUser(nextUser);
        setAuthStatus(nextUser ? 'authenticated' : 'unauthenticated');
      };
      window.addEventListener('storage', handleStorage);
      return () => window.removeEventListener('storage', handleStorage);
    }

    let bc = null;
    const triggerRevalidate = () => {
      authMutationVersionRef.current += 1;
      lastSyncRef.current = Date.now();
      refreshBackendSession({ silent: true });
    };

    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(BACKEND_SYNC_CHANNEL);
        bc.onmessage = triggerRevalidate;
      }
    } catch {
      bc = null;
    }

    const handleStoragePing = (e) => {
      if (e.key === BACKEND_SYNC_PING_KEY || e.key === null) {
        triggerRevalidate();
      }
    };

    const handleFocus = () => {
      if (Date.now() - lastSyncRef.current > 10_000) {
        lastSyncRef.current = Date.now();
        refreshBackendSession({ silent: true });
      }
    };

    window.addEventListener('storage', handleStoragePing);
    window.addEventListener('focus', handleFocus);
    return () => {
      if (bc) bc.close();
      window.removeEventListener('storage', handleStoragePing);
      window.removeEventListener('focus', handleFocus);
    };
  }, [refreshBackendSession]);

  const login = useCallback(async (credentialsOrUser, options = {}) => {
    authMutationVersionRef.current += 1;
    const remember = options?.remember === true;
    setLoading(true);
    try {
      if (!IS_DEMO_MODE) {
        const res = await authApi.login({
          email: credentialsOrUser?.email,
          password: credentialsOrUser?.password,
          rememberMe: remember
        });
        setUser(res.data);
        setAuthStatus('authenticated');
        setAuthError(null);
        broadcastBackendAuthChange('login');
        return res.data;
      }

      if (credentialsOrUser && credentialsOrUser.email && !credentialsOrUser.password) {
        const { password: _p, password_hash: _ph, ...safeUser } = credentialsOrUser;
        if (!isValidDemoSessionUser(safeUser)) {
          throw new Error('Invalid @chitkara.edu.in account session.');
        }
        authApi.setCurrentUser(safeUser, options?.remember !== false);
        setUser(safeUser);
        setAuthStatus('authenticated');
        return safeUser;
      }

      const res = await authApi.login(credentialsOrUser);
      authApi.setCurrentUser(res.data, options?.remember !== false);
      setUser(res.data);
      setAuthStatus('authenticated');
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
      if (!IS_DEMO_MODE) {
        // Backend registration always requires email verification before creating a session
        return res;
      }
      authApi.setCurrentUser(res.data, remember);
      setUser(res.data);
      setAuthStatus('authenticated');
      return res.data;
    } finally {
      setLoading(false);
    }
  }, []);

  const verifyEmail = useCallback(async ({ email, otp, rememberMe = true }) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      const res = await authApi.verifyEmail({ email, otp, rememberMe });
      if (res?.data) {
        setUser(res.data);
        setAuthStatus('authenticated');
        setAuthError(null);
        broadcastBackendAuthChange('login');
      }
      return res;
    } finally {
      setLoading(false);
    }
  }, []);

  const resendVerification = useCallback(async ({ email, password } = {}) => {
    return authApi.resendVerification({ email, password });
  }, []);

  const checkVerificationAndLogin = useCallback(async ({ rememberMe = true } = {}) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      const res = await authApi.checkVerificationAndLogin({ rememberMe });
      if (res?.data) {
        setUser(res.data);
        setAuthStatus('authenticated');
        setAuthError(null);
        broadcastBackendAuthChange('login');
      }
      return res;
    } finally {
      setLoading(false);
    }
  }, []);

  const completeProfile = useCallback(async ({ name, student_id, department, rememberMe = true }) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      const res = await authApi.completeProfile({ name, student_id, department, rememberMe });
      if (res?.sessionCreated && res?.data) {
        setUser(res.data);
        setAuthStatus('authenticated');
        setAuthError(null);
        broadcastBackendAuthChange('login');
      }
      return res;
    } finally {
      setLoading(false);
    }
  }, []);

  const loginWithGoogle = useCallback(async (options = {}) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      const res = await authApi.loginWithGoogle(options);
      if (res?.data) {
        setUser(res.data);
        setAuthStatus('authenticated');
        setAuthError(null);
        if (!IS_DEMO_MODE) {
          broadcastBackendAuthChange('login');
        }
      }
      return res?.data || null;
    } finally {
      setLoading(false);
    }
  }, []);

  const forgotPassword = useCallback(async ({ email }) => {
    return authApi.forgotPassword({ email });
  }, []);

  const resetPassword = useCallback(async ({ email, otp, newPassword }) => {
    const res = await authApi.resetPassword({ email, otp, newPassword });
    if (!IS_DEMO_MODE) {
      authMutationVersionRef.current += 1;
      setUser(null);
      setAuthStatus('unauthenticated');
      broadcastBackendAuthChange('logout');
    }
    return res;
  }, []);

  const logout = useCallback(async (options = {}) => {
    authMutationVersionRef.current += 1;
    setLoading(true);
    try {
      await authApi.logout(options);
      setUser(null);
      setAuthStatus('unauthenticated');
      if (!IS_DEMO_MODE) {
        broadcastBackendAuthChange('logout');
      }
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
        setAuthStatus('authenticated');
      }
    },
    [logout]
  );

  const [workspaceChoice, setWorkspaceChoice] = useState({ accountKey: null, mode: null });
  const canDualMode = canUseDualMode(user);
  const currentAccountKey = getAccountKey(user);
  const workspaceMode = !checkIsAdmin(user)
    ? 'student'
    : !canDualMode
      ? 'admin'
      : workspaceChoice.accountKey === currentAccountKey &&
          (workspaceChoice.mode === 'student' || workspaceChoice.mode === 'admin')
        ? workspaceChoice.mode
        : readWorkspaceMode(user) || 'student';
  const isStudentModeActive = checkIsAdmin(user)
    ? canDualMode
      ? workspaceMode === 'student'
      : false
    : Boolean(user);

  const setWorkspaceMode = useCallback((nextMode) => {
    const activeUser = userRef.current;
    if (!canUseDualMode(activeUser)) return false;
    if (nextMode !== 'student' && nextMode !== 'admin') return false;
    const key = getAccountKey(activeUser);
    writeWorkspaceMode(activeUser, nextMode);
    setWorkspaceChoice({ accountKey: key, mode: nextMode });
    return true;
  }, []);

  const authValue = useMemo(
    () => ({
      user,
      loading,
      authStatus,
      authError,
      authConfig,
      appMode: APP_MODE,
      isDemoMode: IS_DEMO_MODE,
      isCloudMode: IS_CLOUD_MODE,
      role: user?.role || 'guest',
      isAdmin: checkIsAdmin(user),
      canDualMode,
      workspaceMode,
      isStudentModeActive,
      setWorkspaceMode,
      login,
      loginWithGoogle,
      register,
      completeProfile,
      verifyEmail,
      checkVerificationAndLogin,
      resendVerification,
      forgotPassword,
      resetPassword,
      logout,
      refreshSession: () => refreshBackendSession({ silent: false }),
      switchAccount,
      seededUsers: IS_DEMO_MODE ? SEEDED_USERS : []
    }),
    [
      user,
      loading,
      authStatus,
      authError,
      authConfig,
      canDualMode,
      workspaceMode,
      isStudentModeActive,
      setWorkspaceMode,
      login,
      loginWithGoogle,
      register,
      completeProfile,
      verifyEmail,
      checkVerificationAndLogin,
      resendVerification,
      forgotPassword,
      resetPassword,
      logout,
      refreshBackendSession,
      switchAccount
    ]
  );

  return (
    <AuthContext.Provider value={authValue}>
      {children}
    </AuthContext.Provider>
  );
}
