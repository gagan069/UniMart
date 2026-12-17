import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useAuth } from './authContextState.js';
import { getAccountKey } from '../lib/accountStorage.js';
import { IS_DEMO_MODE, IS_CLOUD_MODE } from '../lib/demoMode.js';
import { hasFirebaseLoaded } from '../lib/firebaseState.js';
import { ChatContext, ChatSummaryContext } from './chatContextState.js';
import chatApi from '../api/chatApi.js';
import { isAbortError } from '../api/httpClient.js';
import {
  MAX_CHAT_MESSAGE_LENGTH,
  SUPPORTED_CHAT_REACTIONS,
  computeContiguousSeq,
  formatServerDateDivider,
  formatServerTime,
  mapBackendConversation,
  mapBackendMessage,
  mergeBackendMessages,
  sortConversationsDeterministic,
  toIdStr
} from '../api/chatMapper.js';

import {
  CLOUD_FALLBACK_ACTIVE_MS,
  CLOUD_FALLBACK_INBOX_MS,
  CLOUD_FALLBACK_MAX_BACKOFF_MS,
  CLOUD_FALLBACK_MINIMIZED_MS,
  DEMO_STORAGE_PREFIX,
  INITIAL_HISTORY_LIMIT,
  MAX_CATCHUP_PAGES,
  MAX_REACTION_REFRESH_LIMIT,
  POLL_ACTIVE_MS,
  POLL_INBOX_MS,
  POLL_MAX_BACKOFF_MS,
  POLL_MINIMIZED_MS,
  buildErrorNotice,
  createClientMessageId,
  createInitialThreadState,
  loadDemoConversations,
  loadStoredDrafts,
  reconcileSendOutcomeInThread,
  saveStoredDrafts
} from './chatHelpers.js';

function mergeCloudSyncOpts(a, b) {
  if (!a) return { ...b };
  const minNullable = (x, y) => {
    if (x === null || x === undefined) return y ?? null;
    if (y === null || y === undefined) return x;
    return Math.min(Number(x), Number(y));
  };
  return {
    forceActiveSync: Boolean(a.forceActiveSync || b.forceActiveSync),
    refreshInbox: Boolean(a.refreshInbox || b.refreshInbox),
    refreshActiveAfterReactionRev: minNullable(
      a.refreshActiveAfterReactionRev,
      b.refreshActiveAfterReactionRev
    ),
    refreshActiveAfterMutationRev: minNullable(
      a.refreshActiveAfterMutationRev,
      b.refreshActiveAfterMutationRev
    ),
    refreshActiveReactionSinceMs: minNullable(
      a.refreshActiveReactionSinceMs,
      b.refreshActiveReactionSinceMs
    )
  };
}

export function ChatProvider({ children }) {
  const { user, authStatus, refreshSession } = useAuth() || {};
  const acctKey = getAccountKey(user);

  // =========================================================================
  // DEMO MODE STATE
  // =========================================================================
  const [chatStore, setChatStore] = useState(() => ({
    ownerKey: IS_DEMO_MODE ? acctKey : null,
    conversations: IS_DEMO_MODE ? loadDemoConversations(acctKey) : []
  }));

  // =========================================================================
  // BACKEND MODE STATE
  // =========================================================================
  const [backendConversations, setBackendConversations] = useState([]);
  const [activeConversationDetail, setActiveConversationDetail] = useState(null);
  const [inboxPagination, setInboxPagination] = useState({
    page: 1,
    pageSize: 20,
    total: 0,
    totalPages: 1,
    loading: false,
    loadingMore: false,
    error: null
  });
  const [messagesByConvId, setMessagesByConvId] = useState({});
  const [pendingByConvId, setPendingByConvId] = useState({});
  const [unreadSummary, setUnreadSummary] = useState({
    totalUnreadMessages: 0,
    unreadConversationsCount: 0
  });
  const [inboxScope, setInboxScopeState] = useState('active');
  const [inboxSearchQuery, setInboxSearchQueryState] = useState('');
  const [inboxCounts, setInboxCounts] = useState({
    archivedCount: 0,
    archivedUnreadCount: 0,
    searchTruncated: false
  });
  const [chatStatus, setChatStatus] = useState({
    offline: typeof navigator !== 'undefined' ? navigator.onLine === false : false,
    degraded: false,
    sessionExpired: false,
    lastError: null,
    openingListingId: null,
    actionError: null
  });

  // =========================================================================
  // SHARED MODAL & PRESENTATION STATE
  // =========================================================================
  const [isOpen, setIsOpen] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [activeConversationId, setActiveConversationId] = useState(null);
  const [draftsByConvId, setDraftsByConvId] = useState(() =>
    !IS_DEMO_MODE && acctKey ? loadStoredDrafts(acctKey) : {}
  );

  // =========================================================================
  // EPOCH, ABORT & POLLING REFS
  // =========================================================================
  const accountEpochRef = useRef(0);
  const activeAcctKeyRef = useRef(acctKey);
  const prevAcctKeyRef = useRef(acctKey);
  const userRef = useRef(user);
  const authStatusRef = useRef(authStatus);
  const activeConversationIdRef = useRef(activeConversationId);
  const isOpenRef = useRef(isOpen);
  const isMinimizedRef = useRef(isMinimized);
  const messagesByConvIdRef = useRef(messagesByConvId);
  const pendingByConvIdRef = useRef(pendingByConvId);
  const conversationsRef = useRef(backendConversations);
  const selectionTokenRef = useRef(0);
  const inFlightOpenByListingRef = useRef(new Map());
  const pollAbortRef = useRef(null);
  const pollTimerRef = useRef(null);
  const searchTimerRef = useRef(null);
  const pollCycleIdRef = useRef(0);
  const pollFailuresRef = useRef(0);
  const isPollingTickRunningRef = useRef(false);
  const activePollCounterRef = useRef(0);
  const reactionOlderCursorRef = useRef(new Map());
  const reactionChainByMsgRef = useRef(new Map());
  const reactionMutationSeqRef = useRef(new Map());
  const desiredReactionByMsgRef = useRef(new Map());
  const confirmedReactionEpochByMsgRef = useRef(new Map());
  const reactionEpochCounterRef = useRef(0);
  const lastAckedReadSeqRef = useRef(new Map());
  const isNearBottomRef = useRef(true);
  const cloudSignalUnsubRef = useRef(null);
  const cloudListenerConnectedRef = useRef(false);
  const cloudTokenRefreshTimerRef = useRef(null);
  const cloudFallbackTimerRef = useRef(null);
  const cloudFallbackFailuresRef = useRef(0);
  const cloudSignalWatermarksRef = useRef(new Map());
  const cloudReactionFetchedWatermarkRef = useRef(new Map());
  const cloudReactionRevWatermarkRef = useRef(new Map());
  const cloudMutationRevWatermarkRef = useRef(new Map());
  const cloudKnownSignalRevisionRef = useRef(-1);
  const cloudKnownNotifSeqRef = useRef(-1);
  const cloudKnownAdminSummaryRevRef = useRef(-1);
  const inboxScopeRef = useRef(inboxScope);
  const inboxSearchQueryRef = useRef(inboxSearchQuery);
  useEffect(() => {
    inboxScopeRef.current = inboxScope;
    inboxSearchQueryRef.current = inboxSearchQuery;
  }, [inboxScope, inboxSearchQuery]);
  const cloudSyncAbortRef = useRef(null);
  const cloudSyncTimerRef = useRef(null);
  const cloudSyncInFlightRef = useRef(false);
  const cloudSyncPendingOptsRef = useRef(null);
  const refreshSessionRef = useRef(refreshSession);
  const syncCloudStateRef = useRef(null);
  const scheduleCloudFallbackRef = useRef(null);
  const cloudPermissionDenialsRef = useRef(0);
  const cloudDeferredConnectTimerRef = useRef(null);
  const cloudDeferredIdleIdRef = useRef(null);
  const cloudConnectRealtimeRef = useRef(null);

  useEffect(() => {
    refreshSessionRef.current = refreshSession;
  }, [refreshSession]);

  useEffect(() => {
    userRef.current = user;
    authStatusRef.current = authStatus;
    activeAcctKeyRef.current = acctKey;
    activeConversationIdRef.current = activeConversationId;
    isOpenRef.current = isOpen;
    isMinimizedRef.current = isMinimized;
    messagesByConvIdRef.current = messagesByConvId;
    pendingByConvIdRef.current = pendingByConvId;
    conversationsRef.current = backendConversations;
  }, [
    user,
    authStatus,
    acctKey,
    activeConversationId,
    isOpen,
    isMinimized,
    messagesByConvId,
    pendingByConvId,
    backendConversations
  ]);

  const isCurrentScope = useCallback((epoch, expectedAcctKey) => {
    return accountEpochRef.current === epoch && activeAcctKeyRef.current === expectedAcctKey;
  }, []);

  // Immediately isolate Demo Mode & Backend Mode stores during render on account change
  const [backendOwnerKey, setBackendOwnerKey] = useState(acctKey);
  if (IS_DEMO_MODE && chatStore.ownerKey !== acctKey) {
    setChatStore({
      ownerKey: acctKey,
      conversations: loadDemoConversations(acctKey)
    });
    setActiveConversationId(null);
    setDraftsByConvId({});
    if (isOpen) setIsOpen(false);
    if (isMinimized) setIsMinimized(false);
  }
  if (!IS_DEMO_MODE && backendOwnerKey !== acctKey) {
    setBackendOwnerKey(acctKey);
    setActiveConversationId(null);
    setActiveConversationDetail(null);
    setIsOpen(false);
    setIsMinimized(false);
    setBackendConversations([]);
    setMessagesByConvId({});
    setPendingByConvId({});
    setUnreadSummary({ totalUnreadMessages: 0, unreadConversationsCount: 0 });
    setInboxPagination({
      page: 1,
      pageSize: 20,
      total: 0,
      totalPages: 1,
      loading: false,
      loadingMore: false,
      error: null
    });
    setChatStatus({
      offline: typeof navigator !== 'undefined' ? navigator.onLine === false : false,
      degraded: false,
      sessionExpired: false,
      lastError: null,
      openingListingId: null,
      actionError: null
    });
    setDraftsByConvId(acctKey ? loadStoredDrafts(acctKey) : {});
  }

  // Increment epoch and cancel in-flight polls/locks on account change or logout
  useEffect(() => {
    if (prevAcctKeyRef.current === acctKey) return;
    prevAcctKeyRef.current = acctKey;
    accountEpochRef.current += 1;
    selectionTokenRef.current += 1;

    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
    pollCycleIdRef.current += 1;
    inFlightOpenByListingRef.current.clear();
    reactionOlderCursorRef.current.clear();
    reactionChainByMsgRef.current.clear();
    reactionMutationSeqRef.current.clear();
    desiredReactionByMsgRef.current.clear();
    confirmedReactionEpochByMsgRef.current.clear();
    lastAckedReadSeqRef.current.clear();
    pollFailuresRef.current = 0;
    activePollCounterRef.current = 0;
    isPollingTickRunningRef.current = false;

    if (cloudSignalUnsubRef.current) {
      cloudSignalUnsubRef.current();
      cloudSignalUnsubRef.current = null;
    }
    cloudListenerConnectedRef.current = false;
    if (cloudTokenRefreshTimerRef.current) {
      clearTimeout(cloudTokenRefreshTimerRef.current);
      cloudTokenRefreshTimerRef.current = null;
    }
    if (cloudFallbackTimerRef.current) {
      clearTimeout(cloudFallbackTimerRef.current);
      cloudFallbackTimerRef.current = null;
    }
    if (cloudSyncTimerRef.current) {
      clearTimeout(cloudSyncTimerRef.current);
      cloudSyncTimerRef.current = null;
    }
    cloudSyncPendingOptsRef.current = null;
    cloudSyncInFlightRef.current = false;
    if (cloudSyncAbortRef.current) {
      cloudSyncAbortRef.current.abort();
      cloudSyncAbortRef.current = null;
    }
    cloudFallbackFailuresRef.current = 0;
    cloudPermissionDenialsRef.current = 0;
    cloudSignalWatermarksRef.current.clear();
    cloudReactionFetchedWatermarkRef.current.clear();
    cloudReactionRevWatermarkRef.current.clear();
    cloudMutationRevWatermarkRef.current.clear();
    cloudKnownSignalRevisionRef.current = -1;
    cloudKnownNotifSeqRef.current = -1;
    cloudKnownAdminSummaryRevRef.current = -1;
    setInboxScopeState('active');
    setInboxSearchQueryState('');
    setInboxCounts({ archivedCount: 0, archivedUnreadCount: 0, searchTruncated: false });
    if (IS_CLOUD_MODE && !acctKey && hasFirebaseLoaded()) {
      import('../lib/firebaseClient.js')
        .then((m) => m.signOutCloudClient())
        .catch(() => {});
    }
  }, [acctKey]);

  // Clear in-memory chat state on Demo database reset
  useEffect(() => {
    if (!IS_DEMO_MODE || typeof window === 'undefined') return undefined;
    const handleReset = () => {
      setChatStore({
        ownerKey: acctKey,
        conversations: loadDemoConversations(acctKey)
      });
      setActiveConversationId(null);
      setDraftsByConvId({});
      setIsOpen(false);
      setIsMinimized(false);
    };
    window.addEventListener('unimart:database-reset', handleReset);
    return () => window.removeEventListener('unimart:database-reset', handleReset);
  }, [acctKey]);

  const setDemoConversations = useCallback(
    (updater) => {
      setChatStore((prev) => {
        if (prev.ownerKey !== acctKey) return prev;
        const nextList = typeof updater === 'function' ? updater(prev.conversations) : updater;
        if (acctKey) {
          try {
            localStorage.setItem(`${DEMO_STORAGE_PREFIX}${acctKey}`, JSON.stringify(nextList));
          } catch (e) {
            console.warn('Failed to save chat conversations', e);
          }
        }
        return {
          ownerKey: acctKey,
          conversations: nextList
        };
      });
    },
    [acctKey]
  );

  // =========================================================================
  // BACKEND MODE DATA & POLLING OPERATIONS
  // =========================================================================

  const upsertMappedConversation = useCallback((mappedConv) => {
    if (!mappedConv || !mappedConv.id) return;
    setBackendConversations((prev) => {
      const idx = prev.findIndex((c) => c.id === mappedConv.id);
      const next = idx >= 0 ? [...prev] : [mappedConv, ...prev];
      if (idx >= 0) {
        next[idx] = { ...prev[idx], ...mappedConv };
      }
      return sortConversationsDeterministic(next);
    });
    if (activeConversationIdRef.current === mappedConv.id) {
      setActiveConversationDetail((prev) => (prev ? { ...prev, ...mappedConv } : mappedConv));
    }
  }, []);

  const handleApiErrorSideEffects = useCallback(
    (err, epoch, expectedAcctKey, { silent = false } = {}) => {
      if (!isCurrentScope(epoch, expectedAcctKey) || isAbortError(err)) return;

      if (err?.status === 401) {
        setChatStatus((prev) => ({
          ...prev,
          sessionExpired: true,
          degraded: true,
          lastError: 'Your session expired. Sign in again to continue messaging.'
        }));
        if (refreshSession) {
          refreshSession().catch(() => {});
        }
        return;
      }

      const isOffline =
        err?.status === 0 || (typeof navigator !== 'undefined' && navigator.onLine === false);
      const msg = buildErrorNotice(err);
      setChatStatus((prev) => ({
        ...prev,
        offline: isOffline,
        degraded: isOffline || err?.status >= 500 || err?.status === 429,
        lastError: msg,
        actionError: silent ? prev.actionError : msg
      }));
    },
    [isCurrentScope, refreshSession]
  );

  const fetchUnreadCount = useCallback(
    async ({ signal } = {}) => {
      if (IS_DEMO_MODE || !activeAcctKeyRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      try {
        const res = await chatApi.getUnreadCount({ signal });
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const nextTotal = Number(res?.totalUnreadMessages ?? res?.unreadTotal ?? 0);
        const nextConvs = Number(res?.unreadConversationsCount ?? 0);
        setUnreadSummary((prev) =>
          prev.totalUnreadMessages === nextTotal && prev.unreadConversationsCount === nextConvs
            ? prev
            : { totalUnreadMessages: nextTotal, unreadConversationsCount: nextConvs }
        );
        setChatStatus((prev) =>
          !prev.offline && !prev.degraded && !prev.sessionExpired
            ? prev
            : { ...prev, offline: false, degraded: false, sessionExpired: false }
        );
        return res;
      } catch (err) {
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: true });
        throw err;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope]
  );

  const loadInboxPage = useCallback(
    async (page = 1, { append = false, silent = false, signal, scope, q } = {}) => {
      if (IS_DEMO_MODE || !activeAcctKeyRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      const targetScope = scope ?? inboxScopeRef.current ?? 'active';
      const targetQ = q !== undefined ? String(q).trim() : String(inboxSearchQueryRef.current || '').trim();

      if (!silent) {
        setInboxPagination((prev) => ({
          ...prev,
          loading: !append,
          loadingMore: append,
          error: null
        }));
      }

      try {
        const res = await chatApi.getConversations({
          page,
          pageSize: 20,
          scope: targetScope,
          ...(targetQ ? { q: targetQ } : {}),
          signal
        });
        if (!isCurrentScope(epoch, expectedKey)) return null;

        const mappedItems = (Array.isArray(res?.items) ? res.items : [])
          .map((item) => mapBackendConversation(item, viewerId))
          .filter(Boolean);

        setBackendConversations((prev) => {
          if (!append && page === 1) {
            return sortConversationsDeterministic(mappedItems);
          }
          const byId = new Map(prev.map((c) => [c.id, c]));
          mappedItems.forEach((m) => byId.set(m.id, { ...byId.get(m.id), ...m }));
          return sortConversationsDeterministic(Array.from(byId.values()));
        });

        setInboxCounts({
          archivedCount: Number(res?.archivedCount ?? 0),
          archivedUnreadCount: Number(res?.archivedUnreadCount ?? 0),
          searchTruncated: Boolean(res?.searchTruncated)
        });

        const pg = res?.pagination || {};
        setInboxPagination((prev) => ({
          ...prev,
          page: append ? Number(pg.page || page) : Math.max(1, prev.page),
          pageSize: Number(pg.pageSize || 20),
          total: Number(pg.total ?? mappedItems.length),
          totalPages: Math.max(1, Number(pg.totalPages ?? 1)),
          loading: false,
          loadingMore: false,
          error: null
        }));
        setChatStatus((prev) => ({ ...prev, offline: false, degraded: false, sessionExpired: false }));
        return mappedItems;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey) || isAbortError(err)) return null;
        const msg = buildErrorNotice(err, 'Failed to load conversations.');
        setInboxPagination((prev) => ({
          ...prev,
          loading: false,
          loadingMore: false,
          error: silent ? prev.error : msg
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent });
        throw err;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope]
  );

  const loadMoreConversations = useCallback(async () => {
    if (IS_DEMO_MODE) return;
    if (inboxPagination.loading || inboxPagination.loadingMore) return;
    if (inboxPagination.page < inboxPagination.totalPages) {
      await loadInboxPage(inboxPagination.page + 1, { append: true });
      return;
    }
    if (conversationsRef.current.length < inboxPagination.total && inboxPagination.totalPages >= 1) {
      // If activity shifted older threads across page boundaries while page == totalPages, re-sync tail page
      await loadInboxPage(inboxPagination.totalPages, { append: true });
    }
  }, [inboxPagination.loading, inboxPagination.loadingMore, inboxPagination.page, inboxPagination.total, inboxPagination.totalPages, loadInboxPage]);

  const markConversationRead = useCallback(
    async (convId, targetSeq) => {
      if (IS_DEMO_MODE || !convId || !activeAcctKeyRef.current) return;
      const cid = toIdStr(convId);
      const seqNum = Number(targetSeq || 0);
      if (!Number.isFinite(seqNum) || seqNum <= 0) return;

      if (typeof document !== 'undefined' && document.hidden) return;
      if (!isOpenRef.current || isMinimizedRef.current || activeConversationIdRef.current !== cid) {
        return;
      }

      const conv = conversationsRef.current.find((c) => c.id === cid);
      const alreadyAcked = Math.max(
        Number(conv?.myLastReadSeq || 0),
        Number(lastAckedReadSeqRef.current.get(cid) || 0)
      );
      if (seqNum <= alreadyAcked) return;

      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      lastAckedReadSeqRef.current.set(cid, seqNum);

      try {
        const res = await chatApi.markAsRead(cid, { lastReadSeq: seqNum });
        if (!isCurrentScope(epoch, expectedKey)) return;

        if (res?.conversation) {
          const mapped = mapBackendConversation(res.conversation, viewerId);
          upsertMappedConversation(mapped);
          lastAckedReadSeqRef.current.set(cid, Math.max(seqNum, mapped.myLastReadSeq || 0));
        }
        if (res?.totalUnreadMessages !== undefined || res?.unreadConversationsCount !== undefined) {
          setUnreadSummary({
            totalUnreadMessages: Number(res.totalUnreadMessages ?? 0),
            unreadConversationsCount: Number(res.unreadConversationsCount ?? 0)
          });
        }
      } catch (err) {
        if (lastAckedReadSeqRef.current.get(cid) === seqNum) {
          lastAckedReadSeqRef.current.delete(cid);
        }
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: true });
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, upsertMappedConversation]
  );

  const loadInitialHistory = useCallback(
    async (convId, { signal, force = false } = {}) => {
      if (IS_DEMO_MODE || !convId || !activeAcctKeyRef.current) return;
      const cid = toIdStr(convId);
      const existingThread = messagesByConvIdRef.current[cid];
      if (!force && (existingThread?.loadingInitial || existingThread?.loadedInitial)) {
        return;
      }

      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;

      setMessagesByConvId((prev) => ({
        ...prev,
        [cid]: {
          ...(prev[cid] || createInitialThreadState()),
          loadingInitial: true,
          error: null
        }
      }));

      try {
        const [msgRes, convRes] = await Promise.all([
          chatApi.getMessages(cid, { limit: INITIAL_HISTORY_LIMIT, signal }),
          chatApi.getConversation(cid, { signal }).catch(() => null)
        ]);
        if (!isCurrentScope(epoch, expectedKey)) return;

        const mappedConv = convRes?.conversation
          ? mapBackendConversation(convRes.conversation, viewerId)
          : conversationsRef.current.find((c) => c.id === cid) || null;
        if (mappedConv) {
          upsertMappedConversation(mappedConv);
        }

        const otherLastReadSeq =
          Number(msgRes?.otherParticipantLastReadSeq ?? mappedConv?.otherParticipantLastReadSeq ?? 0);
        const rawItems = Array.isArray(msgRes?.items) ? msgRes.items : [];
        const mappedMsgs = rawItems
          .map((m) => mapBackendMessage(m, viewerId, otherLastReadSeq))
          .filter(Boolean);

        const rawMaxUpdatedAtMs = rawItems.reduce(
          (max, m) => Math.max(max, Number(m?.updatedAtMs || 0)),
          0
        );
        const histMaxSeq = mappedMsgs.reduce(
          (max, m) => Math.max(max, Number(m.conversationSeq || 0)),
          0
        );
        const latestReactionRev = Number(
          msgRes?.latestReactionRev ?? mappedConv?.lastReactionRev ?? 0
        );
        const latestMutationRev = Number(
          msgRes?.latestMutationRev ?? mappedConv?.lastMutationRev ?? latestReactionRev
        );
        if (latestReactionRev > 0) {
          cloudReactionRevWatermarkRef.current.set(
            cid,
            Math.max(cloudReactionRevWatermarkRef.current.get(cid) || 0, latestReactionRev)
          );
        }
        if (latestMutationRev > 0) {
          cloudMutationRevWatermarkRef.current.set(
            cid,
            Math.max(cloudMutationRevWatermarkRef.current.get(cid) || 0, latestMutationRev)
          );
        }
        if (rawMaxUpdatedAtMs > 0) {
          cloudReactionFetchedWatermarkRef.current.set(
            cid,
            Math.max(cloudReactionFetchedWatermarkRef.current.get(cid) || 0, rawMaxUpdatedAtMs)
          );
        }
        const curWm = cloudSignalWatermarksRef.current.get(cid) || {
          lastMessageSeq: 0,
          lastReactionAtMs: 0,
          lastReactionRev: 0,
          lastMutationRev: 0,
          clearedThroughSeq: 0,
          hiddenRev: 0,
          archiveRev: 0,
          lastReadAtMs: 0
        };
        cloudSignalWatermarksRef.current.set(cid, {
          ...curWm,
          lastMessageSeq: Math.max(curWm.lastMessageSeq || 0, histMaxSeq),
          lastReactionAtMs: Math.max(curWm.lastReactionAtMs || 0, rawMaxUpdatedAtMs),
          lastReactionRev: Math.max(curWm.lastReactionRev || 0, latestReactionRev),
          lastMutationRev: Math.max(curWm.lastMutationRev || 0, latestMutationRev)
        });

        setMessagesByConvId((prev) => {
          const curr = prev[cid] || createInitialThreadState();
          const merged = mergeBackendMessages(curr.items, mappedMsgs, otherLastReadSeq);
          const histMaxSeq = mappedMsgs.reduce(
            (max, m) => Math.max(max, Number(m.conversationSeq || 0)),
            0
          );
          const contiguousSeq = histMaxSeq > 0
            ? computeContiguousSeq(merged, histMaxSeq)
            : computeContiguousSeq(merged, curr.contiguousSeq);
          return {
            ...prev,
            [cid]: {
              ...curr,
              items: merged,
              hasMore: Boolean(msgRes?.hasMore),
              nextBeforeSeq: msgRes?.nextCursor ? Number(msgRes.nextCursor) : null,
              contiguousSeq,
              loadedInitial: true,
              loadingInitial: false,
              error: null
            }
          };
        });

        if (mappedMsgs.length > 0) {
          const clientIds = new Set(mappedMsgs.map((m) => m.clientMessageId).filter(Boolean));
          if (clientIds.size > 0) {
            setPendingByConvId((prev) => {
              const list = prev[cid];
              if (!list || list.length === 0) return prev;
              const filtered = list.filter((p) => !clientIds.has(p.clientMessageId));
              return filtered.length === list.length ? prev : { ...prev, [cid]: filtered };
            });
          }
        }

        // Mark ONLY incoming messages genuinely returned and visible in this loaded page
        if (
          isOpenRef.current &&
          !isMinimizedRef.current &&
          activeConversationIdRef.current === cid &&
          !(typeof document !== 'undefined' && document.hidden) &&
          isNearBottomRef.current
        ) {
          const latestIncomingSeq = mappedMsgs
            .filter((m) => !m.isMine)
            .reduce((max, m) => Math.max(max, Number(m.conversationSeq || 0)), 0);
          if (latestIncomingSeq > 0) {
            markConversationRead(cid, latestIncomingSeq);
          }
        }
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey) || isAbortError(err)) return;
        const msg = buildErrorNotice(err, 'Failed to load message history.');
        setMessagesByConvId((prev) => ({
          ...prev,
          [cid]: {
            ...(prev[cid] || createInitialThreadState()),
            loadingInitial: false,
            error: msg
          }
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: true });
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, markConversationRead, upsertMappedConversation]
  );

  const loadOlderMessages = useCallback(
    async (convId = activeConversationIdRef.current) => {
      if (IS_DEMO_MODE || !convId || !activeAcctKeyRef.current) return false;
      const cid = toIdStr(convId);
      const thread = messagesByConvIdRef.current[cid];
      if (!thread || thread.loadingOlder || !thread.hasMore || !thread.nextBeforeSeq) {
        return false;
      }

      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      const conv = conversationsRef.current.find((c) => c.id === cid);
      const cursor = thread.nextBeforeSeq;

      setMessagesByConvId((prev) => ({
        ...prev,
        [cid]: {
          ...(prev[cid] || createInitialThreadState()),
          loadingOlder: true,
          error: null
        }
      }));

      try {
        const res = await chatApi.getMessages(cid, {
          beforeSeq: cursor,
          limit: INITIAL_HISTORY_LIMIT
        });
        if (!isCurrentScope(epoch, expectedKey)) return false;

        const otherLastReadSeq = Number(
          res?.otherParticipantLastReadSeq ?? conv?.otherParticipantLastReadSeq ?? 0
        );
        const mappedOlder = (Array.isArray(res?.items) ? res.items : [])
          .map((m) => mapBackendMessage(m, viewerId, otherLastReadSeq))
          .filter(Boolean);

        setMessagesByConvId((prev) => {
          const curr = prev[cid] || createInitialThreadState();
          const merged = mergeBackendMessages(curr.items, mappedOlder, otherLastReadSeq);
          return {
            ...prev,
            [cid]: {
              ...curr,
              items: merged,
              hasMore: Boolean(res?.hasMore),
              nextBeforeSeq: res?.nextCursor ? Number(res.nextCursor) : null,
              loadingOlder: false,
              error: null
            }
          };
        });
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey) || isAbortError(err)) return false;
        const msg = buildErrorNotice(err, 'Failed to load earlier messages.');
        setMessagesByConvId((prev) => ({
          ...prev,
          [cid]: {
            ...(prev[cid] || createInitialThreadState()),
            loadingOlder: false,
            error: msg
          }
        }));
        return false;
      }
    },
    [isCurrentScope]
  );

  const pollActiveConversation = useCallback(
    async (
      cid,
      {
        signal,
        includeReactionWindow = false,
        reactionSinceMs = null,
        afterReactionRev = null,
        afterMutationRev = null
      } = {}
    ) => {
      if (IS_DEMO_MODE || !cid || !activeAcctKeyRef.current) return;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      const existingThread = messagesByConvIdRef.current[cid];

      if (!existingThread?.loadedInitial) {
        await loadInitialHistory(cid, { signal });
        return;
      }

      const pollStartReactionEpochs = new Map(confirmedReactionEpochByMsgRef.current);

      let latestOtherReadSeq = 0;
      const convRes = await chatApi.getConversation(cid, { signal });
      if (!isCurrentScope(epoch, expectedKey)) return;
      if (convRes?.conversation) {
        const mappedConv = mapBackendConversation(convRes.conversation, viewerId);
        latestOtherReadSeq = mappedConv.otherParticipantLastReadSeq || 0;
        upsertMappedConversation(mappedConv);
      }

      let cursor = existingThread.contiguousSeq || 0;
      let pages = 0;
      let allNewMapped = [];
      let moreAvailable = true;

      while (moreAvailable && pages < MAX_CATCHUP_PAGES) {
        if (!isCurrentScope(epoch, expectedKey)) return;
        const pageRes = await chatApi.getMessages(cid, {
          afterSeq: cursor,
          limit: 100,
          signal
        });
        if (!isCurrentScope(epoch, expectedKey)) return;

        latestOtherReadSeq = Math.max(
          latestOtherReadSeq,
          Number(pageRes?.otherParticipantLastReadSeq ?? 0)
        );
        const batchRaw = Array.isArray(pageRes?.items) ? pageRes.items : [];
        const batch = batchRaw
          .map((m) => mapBackendMessage(m, viewerId, latestOtherReadSeq))
          .filter(Boolean);

        if (batch.length > 0) {
          allNewMapped = allNewMapped.concat(batch);
          const nextContiguous = computeContiguousSeq(batch, cursor);
          if (nextContiguous <= cursor) break;
          cursor = nextContiguous;
        }
        moreAvailable = Boolean(pageRes?.hasMore) && batch.length > 0;
        pages += 1;
      }

      // Incremental Cloud Mode reaction synchronization via deterministic `afterReactionRev`
      // (falls back to `updatedAfterMs` only when a legacy signal lacks `lastReactionRev`).
      let refreshedWindowMapped = [];
      let syncClearedSeq = 0;
      const syncHiddenIdSet = new Set();

      if (afterMutationRev !== null && Number.isFinite(Number(afterMutationRev))) {
        let mutCursor = Number(afterMutationRev);
        let mutPages = 0;
        let mutHasMore = true;
        let maxMutRev = mutCursor;
        let lastLatestMutRev = 0;
        let lastRawCount = 0;

        while (mutHasMore && mutPages < MAX_CATCHUP_PAGES) {
          if (!isCurrentScope(epoch, expectedKey)) return;
          const deltaRes = await chatApi.getMessages(cid, {
            afterMutationRev: mutCursor,
            limit: 100,
            signal
          });
          if (!isCurrentScope(epoch, expectedKey)) return;

          latestOtherReadSeq = Math.max(
            latestOtherReadSeq,
            Number(deltaRes?.otherParticipantLastReadSeq ?? 0)
          );
          syncClearedSeq = Math.max(syncClearedSeq, Number(deltaRes?.clearedThroughSeq ?? 0));
          if (Array.isArray(deltaRes?.hiddenMessageIds)) {
            for (const hid of deltaRes.hiddenMessageIds) {
              syncHiddenIdSet.add(toIdStr(hid));
            }
          }
          lastLatestMutRev = Math.max(
            lastLatestMutRev,
            Number(deltaRes?.latestMutationRev ?? 0)
          );
          const rawDelta = Array.isArray(deltaRes?.items) ? deltaRes.items : [];
          lastRawCount = rawDelta.length;
          for (const rawItem of rawDelta) {
            maxMutRev = Math.max(maxMutRev, Number(rawItem?.mutationRev ?? rawItem?.reactionRev ?? 0));
          }
          if (deltaRes?.maxMutationRev != null) {
            maxMutRev = Math.max(maxMutRev, Number(deltaRes.maxMutationRev));
          }
          const mappedDelta = rawDelta
            .map((m) => mapBackendMessage(m, viewerId, latestOtherReadSeq))
            .filter(Boolean);
          refreshedWindowMapped = refreshedWindowMapped.concat(mappedDelta);

          const nextMutCursor = Number(deltaRes?.nextCursor ?? maxMutRev);
          mutHasMore = Boolean(deltaRes?.hasMore) && rawDelta.length > 0 && nextMutCursor > mutCursor;
          mutCursor = nextMutCursor;
          mutPages += 1;
        }

        if (!mutHasMore && lastRawCount === 0 && lastLatestMutRev > maxMutRev) {
          maxMutRev = lastLatestMutRev;
        }
        if (maxMutRev > 0) {
          cloudMutationRevWatermarkRef.current.set(
            cid,
            Math.max(cloudMutationRevWatermarkRef.current.get(cid) || 0, maxMutRev)
          );
        }
      } else if (afterReactionRev !== null && Number.isFinite(Number(afterReactionRev))) {
        let revCursor = Number(afterReactionRev);
        let revPages = 0;
        let revHasMore = true;
        let maxRev = revCursor;
        let lastLatestReactionRev = 0;
        let lastRawCount = 0;

        while (revHasMore && revPages < MAX_CATCHUP_PAGES) {
          if (!isCurrentScope(epoch, expectedKey)) return;
          const deltaRes = await chatApi.getMessages(cid, {
            afterReactionRev: revCursor,
            limit: 100,
            signal
          });
          if (!isCurrentScope(epoch, expectedKey)) return;

          latestOtherReadSeq = Math.max(
            latestOtherReadSeq,
            Number(deltaRes?.otherParticipantLastReadSeq ?? 0)
          );
          const rawDelta = Array.isArray(deltaRes?.items) ? deltaRes.items : [];
          lastRawCount = rawDelta.length;
          lastLatestReactionRev = Number(deltaRes?.latestReactionRev || 0);
          for (const rawItem of rawDelta) {
            maxRev = Math.max(maxRev, Number(rawItem?.reactionRev || 0));
          }
          if (deltaRes?.maxReactionRev) {
            maxRev = Math.max(maxRev, Number(deltaRes.maxReactionRev));
          }
          const mappedDelta = rawDelta
            .map((m) => mapBackendMessage(m, viewerId, latestOtherReadSeq))
            .filter(Boolean);
          refreshedWindowMapped = refreshedWindowMapped.concat(mappedDelta);

          const nextRevCursor = Number(deltaRes?.nextCursor ?? maxRev);
          revHasMore = Boolean(deltaRes?.hasMore) && rawDelta.length > 0 && nextRevCursor > revCursor;
          revCursor = nextRevCursor;
          revPages += 1;
        }

        if (!revHasMore && lastRawCount === 0 && lastLatestReactionRev > maxRev) {
          maxRev = lastLatestReactionRev;
        }
        if (maxRev > 0) {
          cloudReactionRevWatermarkRef.current.set(
            cid,
            Math.max(cloudReactionRevWatermarkRef.current.get(cid) || 0, maxRev)
          );
        }
      } else if (reactionSinceMs !== null && Number.isFinite(Number(reactionSinceMs))) {
        let deltaCursor = Number(reactionSinceMs);
        let deltaPages = 0;
        let deltaHasMore = true;
        let maxDeltaTs = deltaCursor;

        while (deltaHasMore && deltaPages < MAX_CATCHUP_PAGES) {
          if (!isCurrentScope(epoch, expectedKey)) return;
          const deltaRes = await chatApi.getMessages(cid, {
            updatedAfterMs: deltaCursor,
            limit: 100,
            signal
          });
          if (!isCurrentScope(epoch, expectedKey)) return;

          latestOtherReadSeq = Math.max(
            latestOtherReadSeq,
            Number(deltaRes?.otherParticipantLastReadSeq ?? 0)
          );
          const rawDelta = Array.isArray(deltaRes?.items) ? deltaRes.items : [];
          for (const rawItem of rawDelta) {
            maxDeltaTs = Math.max(maxDeltaTs, Number(rawItem?.updatedAtMs || 0));
          }
          if (deltaRes?.maxUpdatedAtMs) {
            maxDeltaTs = Math.max(maxDeltaTs, Number(deltaRes.maxUpdatedAtMs));
          }
          const mappedDelta = rawDelta
            .map((m) => mapBackendMessage(m, viewerId, latestOtherReadSeq))
            .filter(Boolean);
          refreshedWindowMapped = refreshedWindowMapped.concat(mappedDelta);

          const nextDeltaCursor = Number(deltaRes?.nextCursor ?? maxDeltaTs);
          deltaHasMore = Boolean(deltaRes?.hasMore) && rawDelta.length > 0 && nextDeltaCursor > deltaCursor;
          deltaCursor = nextDeltaCursor;
          deltaPages += 1;
        }

        if (maxDeltaTs > 0) {
          cloudReactionFetchedWatermarkRef.current.set(
            cid,
            Math.max(cloudReactionFetchedWatermarkRef.current.get(cid) || 0, maxDeltaTs)
          );
        }
      } else if (includeReactionWindow && existingThread.items.length > 0) {
        const loadedItems = existingThread.items;
        let maxLoadedSeq = 0;
        let minLoadedSeq = Number.MAX_SAFE_INTEGER;
        for (const m of loadedItems) {
          const s = Number(m.conversationSeq || 0);
          if (s > 0) {
            if (s > maxLoadedSeq) maxLoadedSeq = s;
            if (s < minLoadedSeq) minLoadedSeq = s;
          }
        }
        if (maxLoadedSeq > 0) {
          const refreshLimit = Math.min(Math.max(loadedItems.length, INITIAL_HISTORY_LIMIT), MAX_REACTION_REFRESH_LIMIT);
          const winRes = await chatApi.getMessages(cid, {
            beforeSeq: maxLoadedSeq + 1,
            limit: refreshLimit,
            signal
          });
          if (!isCurrentScope(epoch, expectedKey)) return;
          latestOtherReadSeq = Math.max(
            latestOtherReadSeq,
            Number(winRes?.otherParticipantLastReadSeq ?? 0)
          );
          const newestWinMapped = (Array.isArray(winRes?.items) ? winRes.items : [])
            .map((m) => mapBackendMessage(m, viewerId, latestOtherReadSeq))
            .filter(Boolean);
          refreshedWindowMapped = refreshedWindowMapped.concat(newestWinMapped);

          if (loadedItems.length > MAX_REACTION_REFRESH_LIMIT && newestWinMapped.length > 0) {
            const newestWinMinSeq = newestWinMapped.reduce(
              (min, m) => Math.min(min, Number(m.conversationSeq || 0) || Number.MAX_SAFE_INTEGER),
              Number.MAX_SAFE_INTEGER
            );
            const olderCursor = reactionOlderCursorRef.current.get(cid) || newestWinMinSeq;
            if (olderCursor > minLoadedSeq) {
              const olderWinRes = await chatApi.getMessages(cid, {
                beforeSeq: olderCursor,
                limit: MAX_REACTION_REFRESH_LIMIT,
                signal
              });
              if (!isCurrentScope(epoch, expectedKey)) return;
              const olderWinMapped = (Array.isArray(olderWinRes?.items) ? olderWinRes.items : [])
                .map((m) => mapBackendMessage(m, viewerId, latestOtherReadSeq))
                .filter(Boolean);
              refreshedWindowMapped = refreshedWindowMapped.concat(olderWinMapped);
              const nextCursorSeq = olderWinMapped.reduce(
                (min, m) => Math.min(min, Number(m.conversationSeq || 0) || Number.MAX_SAFE_INTEGER),
                Number.MAX_SAFE_INTEGER
              );
              if (!olderWinRes?.hasMore || nextCursorSeq <= minLoadedSeq || olderWinMapped.length === 0) {
                reactionOlderCursorRef.current.delete(cid);
              } else {
                reactionOlderCursorRef.current.set(cid, nextCursorSeq);
              }
            } else {
              reactionOlderCursorRef.current.delete(cid);
            }
          }
        }
      }

      if (!isCurrentScope(epoch, expectedKey)) return;

      const combinedIncoming = refreshedWindowMapped.concat(allNewMapped);
      const hasVisibilityFilter = syncClearedSeq > 0 || syncHiddenIdSet.size > 0;
      if (combinedIncoming.length > 0 || latestOtherReadSeq > 0 || hasVisibilityFilter) {
        setMessagesByConvId((prev) => {
          const curr = prev[cid] || createInitialThreadState();
          let merged = mergeBackendMessages(curr.items, combinedIncoming, latestOtherReadSeq, {
            preserveReactionForMessage: (msgId) => {
              const msgKey = `${cid}:${msgId}`;
              return (confirmedReactionEpochByMsgRef.current.get(msgKey) || 0) > (pollStartReactionEpochs.get(msgKey) || 0);
            }
          });
          if (hasVisibilityFilter) {
            merged = merged
              .filter((m) => {
                const seq = Number(m.conversationSeq || 0);
                if (syncClearedSeq > 0 && seq > 0 && seq <= syncClearedSeq) return false;
                if (syncHiddenIdSet.has(toIdStr(m.id))) return false;
                return true;
              })
              .map((m) => {
                if (
                  m.replyTo?.messageId &&
                  (syncHiddenIdSet.has(toIdStr(m.replyTo.messageId)) ||
                    (syncClearedSeq > 0 && Number(m.replyTo.conversationSeq || 0) <= syncClearedSeq))
                ) {
                  return {
                    ...m,
                    replyTo: {
                      ...m.replyTo,
                      status: 'unavailable',
                      preview: 'Original message unavailable.'
                    }
                  };
                }
                return m;
              });
          }
          const nextContiguous = computeContiguousSeq(merged, curr.contiguousSeq);
          return {
            ...prev,
            [cid]: {
              ...curr,
              items: merged,
              contiguousSeq: nextContiguous
            }
          };
        });
      }

      if (combinedIncoming.length > 0) {
        const clientIds = new Set(combinedIncoming.map((m) => m.clientMessageId).filter(Boolean));
        if (clientIds.size > 0) {
          setPendingByConvId((prev) => {
            const list = prev[cid];
            if (!list || list.length === 0) return prev;
            const filtered = list.filter((p) => !clientIds.has(p.clientMessageId));
            return filtered.length === list.length ? prev : { ...prev, [cid]: filtered };
          });
        }
      }

      if (
        allNewMapped.length > 0 &&
        isOpenRef.current &&
        !isMinimizedRef.current &&
        activeConversationIdRef.current === cid &&
        !(typeof document !== 'undefined' && document.hidden) &&
        isNearBottomRef.current
      ) {
        const maxIncomingSeq = allNewMapped
          .filter((m) => !m.isMine)
          .reduce((max, m) => Math.max(max, Number(m.conversationSeq || 0)), 0);
        if (maxIncomingSeq > 0) {
          markConversationRead(cid, maxIncomingSeq);
        }
      }
    },
    [isCurrentScope, loadInitialHistory, markConversationRead, upsertMappedConversation]
  );

  // =========================================================================
  // ADAPTIVE POLLING COORDINATOR (BACKEND MODE ONLY)
  // =========================================================================

  const getDesiredPollDelayMs = useCallback(() => {
    let base = POLL_MINIMIZED_MS;
    if (isOpenRef.current && !isMinimizedRef.current) {
      base = activeConversationIdRef.current ? POLL_ACTIVE_MS : POLL_INBOX_MS;
    }
    if (pollFailuresRef.current > 0) {
      return Math.min(POLL_MAX_BACKOFF_MS, base * Math.pow(2, pollFailuresRef.current));
    }
    return base;
  }, []);

  const runPollCycleRef = useRef(null);

  const scheduleNextPoll = useCallback(
    (overrideDelayMs = null) => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      if (IS_DEMO_MODE || IS_CLOUD_MODE) return;
      if (!activeAcctKeyRef.current || authStatusRef.current !== 'authenticated') return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (chatStatus.sessionExpired) return;

      const delayMs = overrideDelayMs !== null ? overrideDelayMs : getDesiredPollDelayMs();
      pollTimerRef.current = setTimeout(() => {
        if (runPollCycleRef.current) {
          runPollCycleRef.current();
        }
      }, delayMs);
    },
    [chatStatus.sessionExpired, getDesiredPollDelayMs]
  );

  const runPollCycle = useCallback(async ({ force = false } = {}) => {
    if (IS_DEMO_MODE || IS_CLOUD_MODE) return;
    if (!activeAcctKeyRef.current || authStatusRef.current !== 'authenticated') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (isPollingTickRunningRef.current && !force) return;

    const cycleId = ++pollCycleIdRef.current;
    const epoch = accountEpochRef.current;
    const expectedKey = activeAcctKeyRef.current;
    const activeCid = activeConversationIdRef.current;
    const modalVisible = isOpenRef.current && !isMinimizedRef.current;

    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
    }
    const controller = new AbortController();
    pollAbortRef.current = controller;
    isPollingTickRunningRef.current = true;

    const ownsCycle = () =>
      pollCycleIdRef.current === cycleId && isCurrentScope(epoch, expectedKey);

    let explicitRetryAfterMs = null;

    try {
      if (modalVisible && activeCid) {
        activePollCounterRef.current += 1;
        const tickCount = activePollCounterRef.current;
        const tasks = [
          pollActiveConversation(activeCid, {
            signal: controller.signal,
            includeReactionWindow: tickCount > 1 && tickCount % 2 === 0
          }),
          fetchUnreadCount({ signal: controller.signal })
        ];
        if (tickCount === 1 || tickCount % 3 === 0) {
          tasks.push(loadInboxPage(1, { silent: true, signal: controller.signal }));
        }
        await Promise.all(tasks);
      } else if (modalVisible) {
        await Promise.all([
          loadInboxPage(1, { silent: true, signal: controller.signal }),
          fetchUnreadCount({ signal: controller.signal })
        ]);
      } else {
        await fetchUnreadCount({ signal: controller.signal });
      }

      if (!ownsCycle()) return;
      pollFailuresRef.current = 0;
      setChatStatus((prev) =>
        !prev.offline && !prev.degraded && !prev.sessionExpired && prev.lastError === null
          ? prev
          : {
              ...prev,
              offline: false,
              degraded: false,
              sessionExpired: false,
              lastError: null
            }
      );
    } catch (err) {
      if (!ownsCycle() || isAbortError(err)) return;
      pollFailuresRef.current = Math.min(pollFailuresRef.current + 1, 5);
      if (err?.retryAfterSeconds) {
        explicitRetryAfterMs = Number(err.retryAfterSeconds) * 1000;
      }
      handleApiErrorSideEffects(err, epoch, expectedKey, { silent: true });
    } finally {
      if (pollAbortRef.current === controller) {
        pollAbortRef.current = null;
      }
      if (ownsCycle()) {
        isPollingTickRunningRef.current = false;
        if (!(typeof document !== 'undefined' && document.hidden)) {
          scheduleNextPoll(explicitRetryAfterMs);
        }
      }
    }
  }, [
    fetchUnreadCount,
    handleApiErrorSideEffects,
    isCurrentScope,
    loadInboxPage,
    pollActiveConversation,
    scheduleNextPoll
  ]);

  useEffect(() => {
    runPollCycleRef.current = runPollCycle;
  }, [runPollCycle]);

  useEffect(() => {
    if (IS_DEMO_MODE || IS_CLOUD_MODE) return undefined;
    if (!acctKey || authStatus !== 'authenticated') {
      pollCycleIdRef.current += 1;
      isPollingTickRunningRef.current = false;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      if (pollAbortRef.current) pollAbortRef.current.abort();
      return undefined;
    }

    if (typeof document !== 'undefined' && document.hidden) {
      return undefined;
    }

    if (isOpen && !isMinimized) {
      scheduleNextPoll(0);
    } else {
      scheduleNextPoll(50);
    }

    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [acctKey, authStatus, isOpen, isMinimized, activeConversationId, fetchUnreadCount, runPollCycle, scheduleNextPoll]);

  useEffect(() => {
    if (IS_DEMO_MODE || IS_CLOUD_MODE) return undefined;

    let focusDebounceTimer = null;
    const triggerImmediateRefresh = () => {
      if (!activeAcctKeyRef.current || authStatusRef.current !== 'authenticated') return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (focusDebounceTimer) clearTimeout(focusDebounceTimer);
      focusDebounceTimer = setTimeout(() => {
        if (runPollCycleRef.current) {
          runPollCycleRef.current({ force: true });
        }
      }, 150);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        pollCycleIdRef.current += 1;
        isPollingTickRunningRef.current = false;
        if (pollTimerRef.current) {
          clearTimeout(pollTimerRef.current);
          pollTimerRef.current = null;
        }
        if (pollAbortRef.current) {
          pollAbortRef.current.abort();
          pollAbortRef.current = null;
        }
      } else {
        triggerImmediateRefresh();
      }
    };

    const handleOffline = () => {
      setChatStatus((prev) => ({
        ...prev,
        offline: true,
        degraded: true,
        lastError: 'You appear to be offline.'
      }));
    };

    const handleOnline = () => {
      pollFailuresRef.current = 0;
      setChatStatus((prev) => ({ ...prev, offline: false }));
      triggerImmediateRefresh();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', triggerImmediateRefresh);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      if (focusDebounceTimer) clearTimeout(focusDebounceTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', triggerImmediateRefresh);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // =========================================================================
  // HYBRID REALTIME SIGNAL & CONSERVATIVE FALLBACK (CLOUD MODE ONLY)
  // =========================================================================

  const runCloudFallbackTickRef = useRef(null);

  const scheduleCloudFallback = useCallback(
    (overrideDelayMs = null) => {
      if (cloudFallbackTimerRef.current) {
        clearTimeout(cloudFallbackTimerRef.current);
        cloudFallbackTimerRef.current = null;
      }
      if (!IS_CLOUD_MODE || cloudListenerConnectedRef.current) return;
      if (!activeAcctKeyRef.current || authStatusRef.current !== 'authenticated') return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (chatStatus.sessionExpired) return;

      let base = CLOUD_FALLBACK_MINIMIZED_MS;
      if (isOpenRef.current && !isMinimizedRef.current) {
        base = activeConversationIdRef.current
          ? CLOUD_FALLBACK_ACTIVE_MS
          : CLOUD_FALLBACK_INBOX_MS;
      }
      const delayMs =
        overrideDelayMs !== null
          ? overrideDelayMs
          : cloudFallbackFailuresRef.current > 0
          ? Math.min(
              CLOUD_FALLBACK_MAX_BACKOFF_MS,
              base * Math.pow(2, cloudFallbackFailuresRef.current)
            )
          : base;

      cloudFallbackTimerRef.current = setTimeout(() => {
        if (runCloudFallbackTickRef.current) {
          runCloudFallbackTickRef.current();
        }
      }, delayMs);
    },
    [chatStatus.sessionExpired]
  );

  const syncCloudStateFromSignal = useCallback(
    async (rawOpts = {}) => {
      if (!IS_CLOUD_MODE || !activeAcctKeyRef.current || authStatusRef.current !== 'authenticated') {
        return;
      }

      if (cloudSyncInFlightRef.current) {
        cloudSyncPendingOptsRef.current = mergeCloudSyncOpts(cloudSyncPendingOptsRef.current, rawOpts);
        return;
      }

      const {
        refreshActiveReactionSinceMs = null,
        refreshActiveAfterReactionRev = null,
        refreshActiveAfterMutationRev = null,
        forceActiveSync = false,
        refreshInbox = true
      } = rawOpts;

      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const activeCid = activeConversationIdRef.current;
      const modalVisible = isOpenRef.current && !isMinimizedRef.current;

      const controller = new AbortController();
      cloudSyncAbortRef.current = controller;
      cloudSyncInFlightRef.current = true;

      try {
        const tasks = [];
        if (
          modalVisible &&
          activeCid &&
          (forceActiveSync ||
            refreshActiveAfterMutationRev !== null ||
            refreshActiveAfterReactionRev !== null ||
            refreshActiveReactionSinceMs !== null)
        ) {
          tasks.push(
            pollActiveConversation(activeCid, {
              signal: controller.signal,
              afterMutationRev: refreshActiveAfterMutationRev,
              afterReactionRev:
                refreshActiveAfterMutationRev === null ? refreshActiveAfterReactionRev : null,
              reactionSinceMs:
                refreshActiveAfterMutationRev === null && refreshActiveAfterReactionRev === null
                  ? refreshActiveReactionSinceMs
                  : null
            })
          );
        }
        if (modalVisible && refreshInbox) {
          tasks.push(loadInboxPage(1, { silent: true, signal: controller.signal }));
        }
        tasks.push(fetchUnreadCount({ signal: controller.signal }));

        await Promise.all(tasks);
        if (!isCurrentScope(epoch, expectedKey)) return;

        cloudFallbackFailuresRef.current = 0;
        setChatStatus((prev) =>
          !prev.offline && !prev.degraded && !prev.sessionExpired && prev.lastError === null
            ? prev
            : {
                ...prev,
                offline: false,
                degraded: false,
                sessionExpired: false,
                lastError: null
              }
        );
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey) || isAbortError(err)) return;
        cloudFallbackFailuresRef.current = Math.min(cloudFallbackFailuresRef.current + 1, 4);
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: true });
      } finally {
        if (cloudSyncAbortRef.current === controller) {
          cloudSyncAbortRef.current = null;
        }
        cloudSyncInFlightRef.current = false;
        const queued = cloudSyncPendingOptsRef.current;
        if (queued && isCurrentScope(epoch, expectedKey) && authStatusRef.current === 'authenticated') {
          cloudSyncPendingOptsRef.current = null;
          syncCloudStateRef.current?.(queued);
        } else {
          cloudSyncPendingOptsRef.current = null;
        }
      }
    },
    [fetchUnreadCount, handleApiErrorSideEffects, isCurrentScope, loadInboxPage, pollActiveConversation]
  );

  const scheduleCoalescedCloudSync = useCallback((opts = {}) => {
    cloudSyncPendingOptsRef.current = mergeCloudSyncOpts(cloudSyncPendingOptsRef.current, opts);
    if (cloudSyncTimerRef.current) return;
    cloudSyncTimerRef.current = setTimeout(() => {
      cloudSyncTimerRef.current = null;
      const pending = cloudSyncPendingOptsRef.current;
      cloudSyncPendingOptsRef.current = null;
      if (pending) {
        syncCloudStateRef.current?.(pending);
      }
    }, 60);
  }, []);

  const runCloudFallbackTick = useCallback(async () => {
    if (!IS_CLOUD_MODE || cloudListenerConnectedRef.current) return;
    if (!activeAcctKeyRef.current || authStatusRef.current !== 'authenticated') return;
    if (typeof document !== 'undefined' && document.hidden) return;

    const activeCid = activeConversationIdRef.current;
    const modalVisible = isOpenRef.current && !isMinimizedRef.current;
    const fetchedReactionRev = activeCid
      ? cloudReactionRevWatermarkRef.current.get(activeCid) ?? 0
      : null;

    await syncCloudStateFromSignal({
      forceActiveSync: Boolean(modalVisible && activeCid),
      refreshActiveAfterReactionRev: modalVisible && activeCid ? fetchedReactionRev : null,
      refreshInbox: Boolean(modalVisible)
    });

    if (!cloudListenerConnectedRef.current && activeAcctKeyRef.current && authStatusRef.current === 'authenticated') {
      scheduleCloudFallback();
    }
  }, [scheduleCloudFallback, syncCloudStateFromSignal]);

  useEffect(() => {
    runCloudFallbackTickRef.current = runCloudFallbackTick;
    syncCloudStateRef.current = syncCloudStateFromSignal;
    scheduleCloudFallbackRef.current = scheduleCloudFallback;
  }, [runCloudFallbackTick, scheduleCloudFallback, syncCloudStateFromSignal]);

  useEffect(() => {
    if (!IS_CLOUD_MODE) return undefined;

    let cancelled = false;
    let reconnectTimer = null;
    let realtimeConnectInFlight = false;

    const cancelDeferredRealtimeConnect = () => {
      if (
        cloudDeferredIdleIdRef.current !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelIdleCallback === 'function'
      ) {
        window.cancelIdleCallback(cloudDeferredIdleIdRef.current);
        cloudDeferredIdleIdRef.current = null;
      }
      if (cloudDeferredConnectTimerRef.current !== null) {
        clearTimeout(cloudDeferredConnectTimerRef.current);
        cloudDeferredConnectTimerRef.current = null;
      }
    };

    const cleanupRealtimeConnection = ({ signOutClient = false } = {}) => {
      cancelDeferredRealtimeConnect();
      if (cloudSignalUnsubRef.current) {
        cloudSignalUnsubRef.current();
        cloudSignalUnsubRef.current = null;
      }
      cloudListenerConnectedRef.current = false;
      if (cloudTokenRefreshTimerRef.current) {
        clearTimeout(cloudTokenRefreshTimerRef.current);
        cloudTokenRefreshTimerRef.current = null;
      }
      if (cloudFallbackTimerRef.current) {
        clearTimeout(cloudFallbackTimerRef.current);
        cloudFallbackTimerRef.current = null;
      }
      if (cloudSyncTimerRef.current) {
        clearTimeout(cloudSyncTimerRef.current);
        cloudSyncTimerRef.current = null;
      }
      cloudSyncPendingOptsRef.current = null;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (signOutClient && hasFirebaseLoaded()) {
        import('../lib/firebaseClient.js')
          .then((m) => m.signOutCloudClient())
          .catch(() => {});
      }
    };

    if (!acctKey || authStatus !== 'authenticated' || !user?.id) {
      cleanupRealtimeConnection({ signOutClient: true });
      return undefined;
    }

    const epoch = accountEpochRef.current;
    const expectedKey = acctKey;
    const uid = String(user.id);

    const handleRealtimeSignalDoc = (signalData, snapshotMeta = {}) => {
      if (cancelled || !isCurrentScope(epoch, expectedKey)) return;
      const fromCache = Boolean(snapshotMeta?.fromCache);
      if (!fromCache) {
        cloudListenerConnectedRef.current = true;
        cloudFallbackFailuresRef.current = 0;
        if (cloudFallbackTimerRef.current) {
          clearTimeout(cloudFallbackTimerRef.current);
          cloudFallbackTimerRef.current = null;
        }
      } else if (!cloudListenerConnectedRef.current) {
        scheduleCloudFallbackRef.current?.();
      }

      if (!signalData || typeof signalData !== 'object') return;
      const incomingRev = Number(signalData.revision ?? 0);
      const isFirstSnapshot = cloudKnownSignalRevisionRef.current < 0;
      cloudKnownSignalRevisionRef.current = Math.max(cloudKnownSignalRevisionRef.current, incomingRev);

      const incomingNotifSeq = Number(signalData.notifSeq ?? 0);
      const prevKnownNotifSeq = cloudKnownNotifSeqRef.current;
      if (prevKnownNotifSeq < 0) {
        cloudKnownNotifSeqRef.current = incomingNotifSeq;
      } else if (!fromCache && incomingNotifSeq > prevKnownNotifSeq) {
        cloudKnownNotifSeqRef.current = incomingNotifSeq;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('unimart:notif-signal', {
              detail: {
                notifSeq: incomingNotifSeq,
                notifId: signalData.lastNotifId || null,
                category: signalData.lastNotifCategory || null,
                type: signalData.lastNotifType || null,
                title: signalData.lastNotifTitle || 'New Alert',
                desc: signalData.lastNotifDesc || '',
                linkTo: signalData.lastNotifLinkTo || null,
                workspaceModeRequired: signalData.lastNotifWorkspaceModeRequired || null
              }
            })
          );
        }
      }

      const incomingAdminRev = Number(signalData.adminSummaryRev ?? 0);
      const prevKnownAdminRev = cloudKnownAdminSummaryRevRef.current;
      if (prevKnownAdminRev < 0) {
        cloudKnownAdminSummaryRevRef.current = incomingAdminRev;
      } else if (!fromCache && incomingAdminRev > prevKnownAdminRev) {
        cloudKnownAdminSummaryRevRef.current = incomingAdminRev;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('unimart:admin-summary-signal', {
              detail: { rev: incomingAdminRev }
            })
          );
        }
      }

      const recentChanges =
        signalData.recentChanges && typeof signalData.recentChanges === 'object'
          ? signalData.recentChanges
          : {};

      const activeCid = activeConversationIdRef.current;
      let anyRemoteChange = false;
      let activeNeedsMsgOrRead = false;
      let activeAfterReactionRev = null;
      let activeAfterMutationRev = null;
      let activeReactionSinceMs = null;

      for (const [cid, entry] of Object.entries(recentChanges)) {
        if (!entry || typeof entry !== 'object') continue;
        const prevWm = cloudSignalWatermarksRef.current.get(cid) || {
          lastMessageSeq: 0,
          lastReactionAtMs: 0,
          lastReactionRev: 0,
          lastMutationRev: 0,
          clearedThroughSeq: 0,
          hiddenRev: 0,
          archiveRev: 0,
          lastReadAtMs: 0
        };
        const msgSeq = Number(entry.lastMessageSeq || 0);
        const reactMs = Number(entry.lastReactionAtMs || 0);
        const reactRev = Number(entry.lastReactionRev || 0);
        const mutRev = Number(entry.lastMutationRev || 0);
        const clearedSeq = Number(entry.clearedThroughSeq || 0);
        const hiddenRev = Number(entry.hiddenRev || 0);
        const archiveRev = Number(entry.archiveRev || 0);
        const readMs = Number(entry.lastReadAtMs || 0);

        const hasKnownConv = conversationsRef.current.some((c) => c.id === cid);
        const loadedMaxSeq = Number(messagesByConvIdRef.current[cid]?.contiguousSeq || 0);
        const loadedReactMs = Number(cloudReactionFetchedWatermarkRef.current.get(cid) || 0);
        const loadedReactRev = Number(cloudReactionRevWatermarkRef.current.get(cid) || 0);
        const loadedMutRev = Number(cloudMutationRevWatermarkRef.current.get(cid) || 0);

        const newMsg = msgSeq > Math.max(prevWm.lastMessageSeq || 0, loadedMaxSeq);
        const newReactByRev = reactRev > Math.max(prevWm.lastReactionRev || 0, loadedReactRev);
        const newReactByMs =
          reactRev === 0 && reactMs > Math.max(prevWm.lastReactionAtMs || 0, loadedReactMs);
        const newReact = newReactByRev || newReactByMs;
        const newMut =
          mutRev > Math.max(prevWm.lastMutationRev || 0, loadedMutRev) ||
          hiddenRev > (prevWm.hiddenRev || 0) ||
          clearedSeq > (prevWm.clearedThroughSeq || 0);
        const newArchive = archiveRev > (prevWm.archiveRev || 0);
        const newRead = readMs > (prevWm.lastReadAtMs || 0);
        const newThread = !hasKnownConv && (msgSeq > 0 || isFirstSnapshot);

        if (newMsg || newReact || newMut || newArchive || newRead || newThread) {
          anyRemoteChange = true;
        }

        if (cid === activeCid) {
          if (newMsg || newRead) {
            activeNeedsMsgOrRead = true;
          }
          if (newMut) {
            activeAfterMutationRev = loadedMutRev;
          } else if (newReact) {
            if (reactRev > 0) {
              activeAfterReactionRev = loadedReactRev;
            } else {
              activeReactionSinceMs = loadedReactMs;
            }
          }
        }

        cloudSignalWatermarksRef.current.set(cid, {
          lastMessageSeq: Math.max(prevWm.lastMessageSeq || 0, msgSeq),
          lastReactionAtMs: Math.max(prevWm.lastReactionAtMs || 0, reactMs),
          lastReactionRev: Math.max(prevWm.lastReactionRev || 0, reactRev),
          lastMutationRev: Math.max(prevWm.lastMutationRev || 0, mutRev),
          clearedThroughSeq: Math.max(prevWm.clearedThroughSeq || 0, clearedSeq),
          hiddenRev: Math.max(prevWm.hiddenRev || 0, hiddenRev),
          archiveRev: Math.max(prevWm.archiveRev || 0, archiveRev),
          lastReadAtMs: Math.max(prevWm.lastReadAtMs || 0, readMs)
        });
      }

      if (anyRemoteChange) {
        scheduleCoalescedCloudSync({
          forceActiveSync: activeNeedsMsgOrRead,
          refreshActiveAfterMutationRev: activeAfterMutationRev,
          refreshActiveAfterReactionRev: activeAfterReactionRev,
          refreshActiveReactionSinceMs: activeReactionSinceMs,
          refreshInbox: true
        });
      }
    };

    const connectRealtime = async ({ force = false } = {}) => {
      cancelDeferredRealtimeConnect();
      if (cancelled || !isCurrentScope(epoch, expectedKey)) return;
      if (!force && (realtimeConnectInFlight || cloudSignalUnsubRef.current)) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        cloudListenerConnectedRef.current = false;
        scheduleCloudFallbackRef.current?.();
        return;
      }

      realtimeConnectInFlight = true;
      try {
        const [tokenRes, fbMod] = await Promise.all([
          chatApi.getRealtimeToken(),
          import('../lib/firebaseClient.js')
        ]);
        if (cancelled || !isCurrentScope(epoch, expectedKey)) return;

        await fbMod.authenticateCloudRealtimeClient(tokenRes.token);
        if (cancelled || !isCurrentScope(epoch, expectedKey)) return;

        if (cloudSignalUnsubRef.current) {
          cloudSignalUnsubRef.current();
          cloudSignalUnsubRef.current = null;
        }

        const unsub = await fbMod.subscribeToCloudInboxSignal(
          uid,
          (sigData, snapMeta) => {
            cloudPermissionDenialsRef.current = 0;
            handleRealtimeSignalDoc(sigData, snapMeta);
          },
          async (err) => {
            if (cancelled || !isCurrentScope(epoch, expectedKey)) return;
            cloudListenerConnectedRef.current = false;
            if (cloudSignalUnsubRef.current) {
              cloudSignalUnsubRef.current();
              cloudSignalUnsubRef.current = null;
            }

            if (err?.code === 'permission-denied' || err?.code === 'unauthenticated') {
              // Verify against authoritative server session (distinguishes logout/suspension from token expiry)
              let refreshedUser = null;
              if (refreshSessionRef.current) {
                refreshedUser = await refreshSessionRef.current().catch(() => null);
              }
              if (cancelled || !isCurrentScope(epoch, expectedKey) || !refreshedUser) {
                cleanupRealtimeConnection({ signOutClient: true });
                return;
              }
              cloudPermissionDenialsRef.current += 1;
              if (cloudPermissionDenialsRef.current > 3) {
                // Stop retrying listener if Firestore rules persistently deny; rely on conservative fallback
                scheduleCloudFallbackRef.current?.();
                return;
              }
            }

            scheduleCloudFallbackRef.current?.();
            const retryShift = Math.max(cloudFallbackFailuresRef.current, cloudPermissionDenialsRef.current);
            const retryMs = Math.min(60000, 5000 * Math.pow(2, retryShift));
            reconnectTimer = setTimeout(() => {
              if (!cancelled && isCurrentScope(epoch, expectedKey)) {
                connectRealtime({ force: true });
              }
            }, retryMs);
          }
        );

        if (cancelled || !isCurrentScope(epoch, expectedKey)) {
          unsub();
          return;
        }

        cloudSignalUnsubRef.current = unsub;
        // Keep conservative fallback armed until the first non-cached server snapshot confirms listener health
        scheduleCloudFallbackRef.current?.();

        // Proactive custom token rotation 5 minutes before expiry (max ~50 min)
        if (tokenRes?.expiresAtMs) {
          const msRemaining = Number(tokenRes.expiresAtMs) - Date.now();
          const refreshInMs = Math.max(60000, Math.min(50 * 60 * 1000, msRemaining - 5 * 60 * 1000));
          if (cloudTokenRefreshTimerRef.current) clearTimeout(cloudTokenRefreshTimerRef.current);
          cloudTokenRefreshTimerRef.current = setTimeout(() => {
            if (!cancelled && isCurrentScope(epoch, expectedKey)) {
              connectRealtime({ force: true });
            }
          }, refreshInMs);
        }
      } catch (err) {
        if (cancelled || !isCurrentScope(epoch, expectedKey)) return;
        cloudListenerConnectedRef.current = false;
        if (err?.status === 401 || err?.status === 403) {
          cleanupRealtimeConnection({ signOutClient: true });
          return;
        }
        scheduleCloudFallbackRef.current?.();
      } finally {
        realtimeConnectInFlight = false;
      }
    };

    cloudConnectRealtimeRef.current = () => connectRealtime();

    // Perform initial summary sync immediately, then establish or defer scoped signal listener
    syncCloudStateRef.current?.({
      forceActiveSync: Boolean(isOpenRef.current && !isMinimizedRef.current && activeConversationIdRef.current),
      refreshInbox: Boolean(isOpenRef.current && !isMinimizedRef.current)
    });
    if (isOpenRef.current && !isMinimizedRef.current) {
      connectRealtime();
    } else if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      cloudDeferredIdleIdRef.current = window.requestIdleCallback(
        () => {
          cloudDeferredIdleIdRef.current = null;
          if (!cancelled && isCurrentScope(epoch, expectedKey)) {
            connectRealtime();
          }
        },
        { timeout: 2000 }
      );
    } else {
      cloudDeferredConnectTimerRef.current = setTimeout(() => {
        cloudDeferredConnectTimerRef.current = null;
        if (!cancelled && isCurrentScope(epoch, expectedKey)) {
          connectRealtime();
        }
      }, 1200);
    }

    const handleVisibilityOrOnline = () => {
      if (cancelled || !isCurrentScope(epoch, expectedKey)) return;
      if (typeof document !== 'undefined' && document.hidden) {
        if (cloudFallbackTimerRef.current) {
          clearTimeout(cloudFallbackTimerRef.current);
          cloudFallbackTimerRef.current = null;
        }
        return;
      }
      setChatStatus((prev) => (prev.offline ? { ...prev, offline: false } : prev));
      const activeCid = activeConversationIdRef.current;
      const modalVisible = isOpenRef.current && !isMinimizedRef.current;
      const reactionRev = activeCid
        ? cloudReactionRevWatermarkRef.current.get(activeCid) ?? 0
        : null;
      syncCloudStateRef.current?.({
        forceActiveSync: Boolean(modalVisible && activeCid),
        refreshActiveAfterReactionRev: modalVisible && activeCid ? reactionRev : null,
        refreshInbox: Boolean(modalVisible)
      });
      if (!cloudListenerConnectedRef.current && !cloudSignalUnsubRef.current && cloudPermissionDenialsRef.current <= 3) {
        connectRealtime();
      }
    };

    const handleOffline = () => {
      setChatStatus((prev) => ({
        ...prev,
        offline: true,
        degraded: true,
        lastError: 'You appear to be offline.'
      }));
    };

    document.addEventListener('visibilitychange', handleVisibilityOrOnline);
    window.addEventListener('online', handleVisibilityOrOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      cancelled = true;
      cloudConnectRealtimeRef.current = null;
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      window.removeEventListener('online', handleVisibilityOrOnline);
      window.removeEventListener('offline', handleOffline);
      cleanupRealtimeConnection({ signOutClient: false });
    };
  }, [acctKey, authStatus, isCurrentScope, scheduleCoalescedCloudSync, user?.id]);

  // If realtime connection was deferred during page load, connect immediately once the user opens chat
  useEffect(() => {
    if (!IS_CLOUD_MODE || !acctKey || authStatus !== 'authenticated' || !user?.id) return;
    if (isOpen && !isMinimized && !cloudListenerConnectedRef.current && !cloudSignalUnsubRef.current && cloudPermissionDenialsRef.current <= 3) {
      cloudConnectRealtimeRef.current?.();
    }
  }, [acctKey, authStatus, isMinimized, isOpen, user?.id]);

  // =========================================================================
  // VIEW MODEL DERIVATION
  // =========================================================================

  const backendConversationsView = useMemo(() => {
    if (IS_DEMO_MODE) return [];
    const list = [...backendConversations];
    if (
      activeConversationDetail &&
      activeConversationDetail.id &&
      !list.some((c) => c.id === activeConversationDetail.id)
    ) {
      list.unshift(activeConversationDetail);
    }
    return sortConversationsDeterministic(list).map((conv) => {
      const thread = messagesByConvId[conv.id];
      const pendingList = pendingByConvId[conv.id] || [];
      return {
        ...conv,
        messages: [...(thread?.items || []), ...pendingList],
        hasMoreHistory: Boolean(thread?.hasMore),
        loadingInitialHistory: Boolean(thread?.loadingInitial),
        loadingOlderHistory: Boolean(thread?.loadingOlder),
        historyError: thread?.error || null
      };
    });
  }, [activeConversationDetail, backendConversations, messagesByConvId, pendingByConvId]);

  const conversations = IS_DEMO_MODE ? chatStore.conversations : backendConversationsView;

  const demoConversationsRef = useRef(chatStore.conversations);
  useEffect(() => {
    demoConversationsRef.current = chatStore.conversations;
  }, [chatStore.conversations]);

  const demoUnreadTotal = useMemo(
    () => chatStore.conversations.reduce((acc, conv) => acc + (conv.unreadCount || 0), 0),
    [chatStore.conversations]
  );

  const unreadTotal = IS_DEMO_MODE ? demoUnreadTotal : unreadSummary.totalUnreadMessages;

  const unreadConversationsCount = useMemo(
    () =>
      IS_DEMO_MODE
        ? chatStore.conversations.filter((c) => (c.unreadCount || 0) > 0).length
        : unreadSummary.unreadConversationsCount,
    [chatStore.conversations, unreadSummary.unreadConversationsCount]
  );

  const activeConversation = useMemo(() => {
    if (IS_DEMO_MODE) {
      return (
        conversations.find((c) => c.id === activeConversationId) ||
        (conversations.length > 0 ? conversations[0] : null)
      );
    }
    if (!activeConversationId) return null;
    return conversations.find((c) => c.id === activeConversationId) || null;
  }, [conversations, activeConversationId]);

  const composerDraft = activeConversation?.id ? draftsByConvId[activeConversation.id] || '' : '';

  const setComposerDraft = useCallback(
    (nextText) => {
      const targetConvId = activeConversation?.id;
      if (!targetConvId) return;
      const val = typeof nextText === 'string' ? nextText.slice(0, MAX_CHAT_MESSAGE_LENGTH) : '';
      setDraftsByConvId((prev) => {
        const next = { ...prev, [targetConvId]: val };
        if (!IS_DEMO_MODE && activeAcctKeyRef.current) {
          saveStoredDrafts(activeAcctKeyRef.current, next);
        }
        return next;
      });
    },
    [activeConversation?.id]
  );

  // =========================================================================
  // ACTIONS (DEMO + BACKEND)
  // =========================================================================

  const demoMarkAsRead = useCallback(
    (convId) => {
      setDemoConversations((prev) =>
        prev.map((c) => (c.id === convId && c.unreadCount > 0 ? { ...c, unreadCount: 0 } : c))
      );
    },
    [setDemoConversations]
  );

  const openChatWithItem = useCallback(
    async (item, options = {}) => {
      if (!userRef.current || !item) return null;

      if (IS_DEMO_MODE) {
        const refreshedListingSnapshot = {
          id: item.id,
          title: item.title,
          price: item.price,
          origPrice: item.origPrice,
          condition: item.condition || 'Verified',
          image: item.image || (item.photos && item.photos[0]) || null,
          category: item.category || 'General',
          meetupSpot: item.notes || item.pickupSpot || item.meetupSpot || 'Library Entrance',
          status: item.status === 'sold' ? 'Sold' : 'Available',
          sublabel: `${item.condition || 'Verified'} • ${item.category || 'Item'}`,
          dateLabel: 'Today'
        };

        const existing = demoConversationsRef.current.find(
          (c) => String(c.listing?.id) === String(item.id)
        );

        if (existing) {
          setDemoConversations((prev) =>
            prev.map((c) =>
              c.id === existing.id
                ? {
                    ...c,
                    unreadCount: 0,
                    listing: { ...c.listing, ...refreshedListingSnapshot }
                  }
                : c
            )
          );
          setActiveConversationId(existing.id);
          if (options?.draftText) {
            setDraftsByConvId((prev) => ({
              ...prev,
              [existing.id]: String(options.draftText).slice(0, MAX_CHAT_MESSAGE_LENGTH)
            }));
          }
          setIsOpen(true);
          setIsMinimized(false);
          return existing;
        }

        const sellerName = item.seller || 'Campus Seller';
        const newConvId = `conv_item_${item.id}_${Date.now()}`;
        const newConversation = {
          id: newConvId,
          sellerId: item.seller_id || `seller_${item.id}`,
          participant: {
            id: item.seller_id || `seller_${item.id}`,
            name: sellerName,
            displayName: sellerName,
            roleLabel: 'Seller',
            badge: sellerName.charAt(0).toUpperCase() || 'S',
            department:
              item.categoryTheme === 'theme-academic'
                ? 'Academic Department'
                : 'Chitkara Campus Member',
            avatar: sellerName.charAt(0).toUpperCase() || 'S',
            avatarBg: '#70182c',
            online: true,
            verified: true
          },
          listing: refreshedListingSnapshot,
          unreadCount: 0,
          lastUpdated: Date.now(),
          messages: []
        };

        setDemoConversations((prev) => [newConversation, ...prev]);
        setActiveConversationId(newConvId);
        if (options?.draftText) {
          setDraftsByConvId((prev) => ({
            ...prev,
            [newConvId]: String(options.draftText).slice(0, MAX_CHAT_MESSAGE_LENGTH)
          }));
        }
        setIsOpen(true);
        setIsMinimized(false);
        return newConversation;
      }

      // BACKEND & CLOUD MODE: Create or retrieve persistent listing-specific conversation
      const listingId = toIdStr(item.id);
      if (!listingId) return null;

      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      const myToken = ++selectionTokenRef.current;

      setChatStatus((prev) => ({ ...prev, openingListingId: listingId, actionError: null }));

      const inflightKey = `${epoch}:${listingId}`;
      let requestPromise = inFlightOpenByListingRef.current.get(inflightKey);
      if (!requestPromise) {
        requestPromise = chatApi.startOrGetConversation({ listingId }).finally(() => {
          inFlightOpenByListingRef.current.delete(inflightKey);
        });
        inFlightOpenByListingRef.current.set(inflightKey, requestPromise);
      }

      try {
        const res = await requestPromise;
        if (!isCurrentScope(epoch, expectedKey)) return null;

        const mapped = mapBackendConversation(res?.conversation, viewerId);
        if (!mapped || !mapped.id) {
          throw new Error('Server did not return a valid conversation.');
        }

        upsertMappedConversation(mapped);
        setActiveConversationDetail(mapped);
        isNearBottomRef.current = true;

        if (options?.draftText) {
          setDraftsByConvId((prev) => {
            const next = {
              ...prev,
              [mapped.id]: String(options.draftText).slice(0, MAX_CHAT_MESSAGE_LENGTH)
            };
            saveStoredDrafts(expectedKey, next);
            return next;
          });
        }

        setChatStatus((prev) => ({ ...prev, openingListingId: null, actionError: null }));

        if (selectionTokenRef.current === myToken) {
          setActiveConversationId(mapped.id);
          setIsOpen(true);
          setIsMinimized(false);
          loadInitialHistory(mapped.id, { force: true });
          if (conversationsRef.current.length <= 1) {
            loadInboxPage(1, { silent: true }).catch(() => {});
          }
        }
        return mapped;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const msg = buildErrorNotice(err, 'Could not open conversation for this listing.');
        setChatStatus((prev) => ({ ...prev, openingListingId: null, actionError: msg }));
        throw err;
      }
    },
    [isCurrentScope, loadInboxPage, loadInitialHistory, setDemoConversations, upsertMappedConversation]
  );

  const openConversation = useCallback(
    (convId) => {
      const cid = convId ? toIdStr(convId) : null;
      selectionTokenRef.current += 1;
      isNearBottomRef.current = true;
      setActiveConversationId(cid);
      setIsOpen(true);
      setIsMinimized(false);

      if (!cid) return;

      if (IS_DEMO_MODE) {
        demoMarkAsRead(cid);
      } else {
        const found = conversationsRef.current.find((c) => c.id === cid) || null;
        if (found) setActiveConversationDetail(found);
        const existingThread = messagesByConvIdRef.current[cid];
        if (!existingThread?.loadedInitial) {
          loadInitialHistory(cid, { force: true });
        } else if (IS_CLOUD_MODE) {
          const wm = cloudSignalWatermarksRef.current.get(cid);
          const loadedReactRev = cloudReactionRevWatermarkRef.current.get(cid) ?? 0;
          const loadedReactMs = cloudReactionFetchedWatermarkRef.current.get(cid) ?? 0;
          const needsRevCatchup = wm && Number(wm.lastReactionRev || 0) > loadedReactRev;
          const needsLegacyMsCatchup =
            (!wm?.lastReactionRev || Number(wm.lastReactionRev) === 0) &&
            wm &&
            Number(wm.lastReactionAtMs || 0) > loadedReactMs;
          const needsCatchup =
            (wm && Number(wm.lastMessageSeq || 0) > Number(existingThread.contiguousSeq || 0)) ||
            needsRevCatchup ||
            needsLegacyMsCatchup ||
            (found && Number(found.lastMessageSeq || 0) > Number(existingThread.contiguousSeq || 0));
          if (needsCatchup) {
            pollActiveConversation(cid, {
              afterReactionRev: needsRevCatchup ? loadedReactRev : null,
              reactionSinceMs: !needsRevCatchup && needsLegacyMsCatchup ? loadedReactMs : null
            }).catch(() => {});
          }
        }
      }
    },
    [demoMarkAsRead, loadInitialHistory, pollActiveConversation]
  );

  const openInbox = useCallback(() => {
    selectionTokenRef.current += 1;
    if (!IS_DEMO_MODE) {
      setActiveConversationId(null);
      setActiveConversationDetail(null);
      setIsOpen(true);
      setIsMinimized(false);
      if (activeAcctKeyRef.current) {
        loadInboxPage(1);
      }
      return;
    }
    setIsOpen(true);
    setIsMinimized(false);
  }, [loadInboxPage]);

  const closeChat = useCallback(() => {
    setIsOpen(false);
    setIsMinimized(false);
  }, []);

  const toggleChat = useCallback(() => {
    if (IS_DEMO_MODE) {
      setIsOpen((prev) => !prev);
      setIsMinimized(false);
      return;
    }
    const next = !isOpenRef.current;
    setIsOpen(next);
    if (next) {
      setIsMinimized(false);
      if (activeAcctKeyRef.current) {
        loadInboxPage(1);
        const activeCid = activeConversationIdRef.current;
        if (activeCid) {
          const existingThread = messagesByConvIdRef.current[activeCid];
          if (!existingThread?.loadedInitial) {
            loadInitialHistory(activeCid);
          } else if (IS_CLOUD_MODE) {
            pollActiveConversation(activeCid, {
              afterReactionRev: cloudReactionRevWatermarkRef.current.get(activeCid) ?? 0
            }).catch(() => {});
          }
        }
      }
    }
  }, [loadInboxPage, loadInitialHistory, pollActiveConversation]);

  const reconcileConfirmedSend = useCallback(
    ({ cid, mappedConv, mappedMsg, clientMessageId }) => {
      const confirmedSeq = Number(mappedMsg?.conversationSeq || mappedConv?.lastMessageSeq || 0);
      if (confirmedSeq > 0) {
        const curWm = cloudSignalWatermarksRef.current.get(cid) || {
          lastMessageSeq: 0,
          lastReactionAtMs: 0,
          lastReactionRev: 0,
          lastReadAtMs: 0
        };
        cloudSignalWatermarksRef.current.set(cid, {
          ...curWm,
          lastMessageSeq: Math.max(curWm.lastMessageSeq || 0, confirmedSeq)
        });
      }
      if (mappedConv) {
        upsertMappedConversation(mappedConv);
      }
      setPendingByConvId((prev) => ({
        ...prev,
        [cid]: (prev[cid] || []).filter((p) => p.clientMessageId !== clientMessageId)
      }));
      if (mappedMsg) {
        setMessagesByConvId((prev) => ({
          ...prev,
          [cid]: reconcileSendOutcomeInThread(
            prev[cid],
            mappedMsg,
            mappedConv?.otherParticipantLastReadSeq ?? 0
          )
        }));
      }
    },
    [upsertMappedConversation]
  );

  const toggleMinimize = useCallback(() => {
    setIsMinimized((prev) => {
      const next = !prev;
      if (!next && !IS_DEMO_MODE && activeConversationIdRef.current) {
        loadInitialHistory(activeConversationIdRef.current, { force: true });
      }
      return next;
    });
  }, [loadInitialHistory]);

  const sendMessage = useCallback(
    async (text, options = {}) => {
      const targetConvId = activeConversation?.id;
      const rawText = typeof text === 'string' ? text : '';
      const trimmedText = rawText.trim();
      if (!targetConvId || !trimmedText) return null;

      const replyTarget = options?.replyTo && (options.replyTo.id || options.replyTo.messageId)
        ? {
            messageId: toIdStr(options.replyTo.id || options.replyTo.messageId),
            conversationSeq: Number(options.replyTo.conversationSeq || 0),
            senderId: toIdStr(options.replyTo.senderId),
            senderName: options.replyTo.senderName || (options.replyTo.isMine ? 'You' : 'Student'),
            status: 'available',
            preview: String(options.replyTo.body ?? options.replyTo.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
          }
        : null;

      if (IS_DEMO_MODE) {
        const bounded = trimmedText.slice(0, MAX_CHAT_MESSAGE_LENGTH);
        const now = new Date();
        const timeStr = now
          .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true })
          .toLowerCase();
        const dateStr = now.toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric'
        });
        const userMsg = {
          id: `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          sender: 'user',
          senderName: 'You',
          timestamp: timeStr,
          date: dateStr,
          type: 'text',
          text: bounded,
          body: bounded,
          replyTo: replyTarget,
          readReceipt: 'Sent'
        };

        setDemoConversations((prev) =>
          prev.map((c) =>
            c.id === targetConvId
              ? { ...c, lastUpdated: Date.now(), archived: false, messages: [...c.messages, userMsg] }
              : c
          )
        );
        setActiveConversationId(targetConvId);
        setDraftsByConvId((prev) => {
          if (!prev[targetConvId]) return prev;
          const next = { ...prev };
          delete next[targetConvId];
          return next;
        });
        return userMsg;
      }

      // BACKEND MODE
      if (rawText.length > MAX_CHAT_MESSAGE_LENGTH) {
        setChatStatus((prev) => ({
          ...prev,
          actionError: `Message cannot exceed ${MAX_CHAT_MESSAGE_LENGTH} characters.`
        }));
        return null;
      }
      if (!activeAcctKeyRef.current || !userRef.current) return null;

      const cid = toIdStr(targetConvId);
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;
      const viewerName = userRef.current.name || 'You';
      const clientMessageId = createClientMessageId();
      const nowIso = new Date().toISOString();

      const pendingMsg = {
        id: clientMessageId,
        clientMessageId,
        conversationId: cid,
        senderId: toIdStr(viewerId),
        sender: 'user',
        senderName: viewerName,
        isMine: true,
        body: rawText,
        text: rawText,
        replyTo: replyTarget,
        createdAt: nowIso,
        timestamp: formatServerTime(nowIso),
        date: formatServerDateDivider(nowIso),
        reactions: [],
        myReactions: [],
        reactionCounts: {},
        readReceipt: null,
        deliveryStatus: 'pending',
        error: null,
        idempotencyConflict: false
      };

      setPendingByConvId((prev) => ({
        ...prev,
        [cid]: [...(prev[cid] || []), pendingMsg]
      }));
      setDraftsByConvId((prev) => {
        if (!(cid in prev)) return prev;
        const next = { ...prev };
        delete next[cid];
        if (activeAcctKeyRef.current) saveStoredDrafts(activeAcctKeyRef.current, next);
        return next;
      });
      isNearBottomRef.current = true;

      try {
        const res = await chatApi.sendMessage({
          conversationId: cid,
          body: rawText,
          clientMessageId,
          replyToMessageId: replyTarget?.messageId || null
        });
        if (!isCurrentScope(epoch, expectedKey)) return null;

        const mappedConv = res?.conversation
          ? mapBackendConversation(res.conversation, viewerId)
          : null;
        const mappedMsg = res?.message
          ? mapBackendMessage(res.message, viewerId, mappedConv?.otherParticipantLastReadSeq ?? 0)
          : null;

        reconcileConfirmedSend({ cid, mappedConv, mappedMsg, clientMessageId });
        return mappedMsg;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;

        const existingConfirmed = (messagesByConvIdRef.current[cid]?.items || []).find(
          (m) => m.clientMessageId === clientMessageId
        );
        if (existingConfirmed) {
          setPendingByConvId((prev) => ({
            ...prev,
            [cid]: (prev[cid] || []).filter((p) => p.clientMessageId !== clientMessageId)
          }));
          return existingConfirmed;
        }

        const errMsg = buildErrorNotice(err, 'Message failed to send.');
        setPendingByConvId((prev) => ({
          ...prev,
          [cid]: (prev[cid] || []).map((p) =>
            p.clientMessageId === clientMessageId
              ? {
                  ...p,
                  deliveryStatus: 'failed',
                  error: errMsg,
                  idempotencyConflict: err?.code === 'IDEMPOTENCY_CONFLICT'
                }
              : p
          )
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return null;
      }
    },
    [
      activeConversation?.id,
      handleApiErrorSideEffects,
      isCurrentScope,
      reconcileConfirmedSend,
      setDemoConversations
    ]
  );

  const retryMessage = useCallback(
    async (clientMessageId, convId = activeConversationIdRef.current) => {
      if (IS_DEMO_MODE || !convId || !clientMessageId || !activeAcctKeyRef.current) return null;
      const cid = toIdStr(convId);
      const pendingList = pendingByConvIdRef.current[cid] || [];
      const target = pendingList.find((p) => p.clientMessageId === clientMessageId);
      if (!target) return null;

      const alreadyConfirmed = (messagesByConvIdRef.current[cid]?.items || []).find(
        (m) => m.clientMessageId === clientMessageId
      );
      if (alreadyConfirmed) {
        setPendingByConvId((prev) => ({
          ...prev,
          [cid]: (prev[cid] || []).filter((p) => p.clientMessageId !== clientMessageId)
        }));
        return alreadyConfirmed;
      }

      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;

      setPendingByConvId((prev) => ({
        ...prev,
        [cid]: (prev[cid] || []).map((p) =>
          p.clientMessageId === clientMessageId
            ? { ...p, deliveryStatus: 'pending', error: null }
            : p
        )
      }));

      try {
        const res = await chatApi.sendMessage({
          conversationId: cid,
          body: target.body,
          clientMessageId: target.clientMessageId,
          replyToMessageId: target.replyTo?.messageId || null
        });
        if (!isCurrentScope(epoch, expectedKey)) return null;

        const mappedConv = res?.conversation
          ? mapBackendConversation(res.conversation, viewerId)
          : null;
        const mappedMsg = res?.message
          ? mapBackendMessage(res.message, viewerId, mappedConv?.otherParticipantLastReadSeq ?? 0)
          : null;

        reconcileConfirmedSend({ cid, mappedConv, mappedMsg, clientMessageId });
        return mappedMsg;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const errMsg = buildErrorNotice(err, 'Retry failed.');
        setPendingByConvId((prev) => ({
          ...prev,
          [cid]: (prev[cid] || []).map((p) =>
            p.clientMessageId === clientMessageId
              ? {
                  ...p,
                  deliveryStatus: 'failed',
                  error: errMsg,
                  idempotencyConflict: err?.code === 'IDEMPOTENCY_CONFLICT'
                }
              : p
          )
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return null;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, reconcileConfirmedSend]
  );

  const dismissFailedMessage = useCallback(
    (clientMessageId, convId = activeConversationIdRef.current) => {
      if (!convId || !clientMessageId) return;
      const cid = toIdStr(convId);
      setPendingByConvId((prev) => ({
        ...prev,
        [cid]: (prev[cid] || []).filter((p) => p.clientMessageId !== clientMessageId)
      }));
    },
    []
  );

  const toggleReaction = useCallback(
    async (messageId, emoji) => {
      const targetConvId = activeConversation?.id;
      if (!targetConvId || !SUPPORTED_CHAT_REACTIONS.includes(emoji)) return;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) => {
            if (c.id === targetConvId) {
              return {
                ...c,
                messages: c.messages.map((m) => {
                  if (m.id === messageId) {
                    const current = Array.isArray(m.myReactions) ? m.myReactions : (m.reactions || []);
                    const hasEmoji = current.includes(emoji);
                    const next = hasEmoji ? [] : [emoji];
                    return {
                      ...m,
                      reactions: next,
                      myReactions: next,
                      reactionCounts: next.length > 0 ? { [emoji]: 1 } : {}
                    };
                  }
                  return m;
                })
              };
            }
            return c;
          })
        );
        return;
      }

      if (!activeAcctKeyRef.current) return;
      const cid = toIdStr(targetConvId);
      const mid = toIdStr(messageId);
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      const key = `${cid}:${mid}`;

      const msg = (messagesByConvIdRef.current[cid]?.items || []).find((m) => m.id === mid);
      if (!msg) return;

      const baseSelected = desiredReactionByMsgRef.current.has(key)
        ? desiredReactionByMsgRef.current.get(key)
        : (Array.isArray(msg.myReactions) && msg.myReactions[0]) || null;

      const isRemovingSame = baseSelected === emoji;
      const action = isRemovingSame ? 'remove' : 'set';
      const nextDesired = isRemovingSame ? null : emoji;

      const nextSeq = (reactionMutationSeqRef.current.get(key) || 0) + 1;
      reactionMutationSeqRef.current.set(key, nextSeq);
      desiredReactionByMsgRef.current.set(key, nextDesired);

      const prevChain = reactionChainByMsgRef.current.get(key) || Promise.resolve();
      const nextChain = prevChain
        .catch(() => {})
        .then(async () => {
          if (!isCurrentScope(epoch, expectedKey)) return;
          try {
            const res = await chatApi.toggleReaction(cid, mid, emoji, { action });
            if (!isCurrentScope(epoch, expectedKey)) return;
            const isLatest = reactionMutationSeqRef.current.get(key) === nextSeq;
            if (isLatest) {
              desiredReactionByMsgRef.current.delete(key);
            }
            if (res?.message && isLatest) {
              const returnedRev = Number(res.message.reactionRev || 0);
              const updatedMs = Number(res.message.updatedAtMs || 0);
              if (returnedRev > 0) {
                const curWm = cloudSignalWatermarksRef.current.get(cid) || {
                  lastMessageSeq: 0,
                  lastReactionAtMs: 0,
                  lastReactionRev: 0,
                  lastReadAtMs: 0
                };
                cloudSignalWatermarksRef.current.set(cid, {
                  ...curWm,
                  lastReactionRev: Math.max(curWm.lastReactionRev || 0, returnedRev),
                  lastReactionAtMs: Math.max(curWm.lastReactionAtMs || 0, updatedMs)
                });
                const prevLoadedRev = Number(cloudReactionRevWatermarkRef.current.get(cid) || 0);
                // Only advance loaded reaction rev watermark if contiguous (prevents skipping concurrent remote reaction)
                if (returnedRev === prevLoadedRev + 1) {
                  cloudReactionRevWatermarkRef.current.set(cid, returnedRev);
                }
              } else if (updatedMs > 0) {
                const curWm = cloudSignalWatermarksRef.current.get(cid) || {
                  lastMessageSeq: 0,
                  lastReactionAtMs: 0,
                  lastReactionRev: 0,
                  lastReadAtMs: 0
                };
                cloudSignalWatermarksRef.current.set(cid, {
                  ...curWm,
                  lastReactionAtMs: Math.max(curWm.lastReactionAtMs || 0, updatedMs)
                });
                cloudReactionFetchedWatermarkRef.current.set(
                  cid,
                  Math.max(cloudReactionFetchedWatermarkRef.current.get(cid) || 0, updatedMs)
                );
              }
              reactionEpochCounterRef.current += 1;
              confirmedReactionEpochByMsgRef.current.set(key, reactionEpochCounterRef.current);
              const conv = conversationsRef.current.find((c) => c.id === cid);
              const mapped = mapBackendMessage(
                res.message,
                viewerId,
                conv?.otherParticipantLastReadSeq ?? 0
              );
              setMessagesByConvId((prev) => {
                const curr = prev[cid] || createInitialThreadState();
                return {
                  ...prev,
                  [cid]: {
                    ...curr,
                    items: mergeBackendMessages(curr.items, [mapped], conv?.otherParticipantLastReadSeq ?? 0)
                  }
                };
              });
            }
          } catch (err) {
            if (!isCurrentScope(epoch, expectedKey)) return;
            if (reactionMutationSeqRef.current.get(key) === nextSeq) {
              desiredReactionByMsgRef.current.delete(key);
            }
            handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
          } finally {
            if (reactionChainByMsgRef.current.get(key) === nextChain) {
              reactionChainByMsgRef.current.delete(key);
            }
          }
        });

      reactionChainByMsgRef.current.set(key, nextChain);
      return nextChain;
    },
    [activeConversation?.id, handleApiErrorSideEffects, isCurrentScope, setDemoConversations]
  );

  const reportViewportNearBottom = useCallback(
    (isNearBottom) => {
      const next = Boolean(isNearBottom);
      const changed = isNearBottomRef.current !== next;
      isNearBottomRef.current = next;

      if (changed && next && !IS_DEMO_MODE) {
        const cid = activeConversationIdRef.current;
        if (cid && isOpenRef.current && !isMinimizedRef.current) {
          const items = messagesByConvIdRef.current[cid]?.items || [];
          const maxIncomingSeq = items
            .filter((m) => !m.isMine)
            .reduce((max, m) => Math.max(max, Number(m.conversationSeq || 0)), 0);
          if (maxIncomingSeq > 0) {
            markConversationRead(cid, maxIncomingSeq);
          }
        }
      }
    },
    [markConversationRead]
  );

  const clearAllChats = useCallback(() => {
    if (!IS_DEMO_MODE) {
      setDraftsByConvId({});
      if (activeAcctKeyRef.current) {
        try {
          localStorage.removeItem(`unimart_chat_drafts_v1_${activeAcctKeyRef.current}`);
        } catch {
          // Ignore storage removal errors
        }
      }
      return;
    }
    setDemoConversations([]);
    setActiveConversationId(null);
    setIsOpen(false);
    setDraftsByConvId({});
    if (acctKey) {
      try {
        localStorage.removeItem(`${DEMO_STORAGE_PREFIX}${acctKey}`);
      } catch {
        // Ignore storage removal errors
      }
    }
  }, [acctKey, setDemoConversations]);

  const clearChatActionError = useCallback(() => {
    setChatStatus((prev) => (prev.actionError === null ? prev : { ...prev, actionError: null }));
  }, []);

  const refreshInbox = useCallback(() => loadInboxPage(1), [loadInboxPage]);

  const setInboxScope = useCallback(
    (nextScope) => {
      const normalized = nextScope === 'archived' ? 'archived' : 'active';
      inboxScopeRef.current = normalized;
      setInboxScopeState(normalized);
      if (!IS_DEMO_MODE && activeAcctKeyRef.current) {
        loadInboxPage(1, { scope: normalized, q: inboxSearchQueryRef.current }).catch(() => {});
      }
    },
    [loadInboxPage]
  );

  useEffect(() => {
    return () => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
    };
  }, []);

  const setInboxSearchQuery = useCallback(
    (nextQuery) => {
      const val = typeof nextQuery === 'string' ? nextQuery : '';
      inboxSearchQueryRef.current = val;
      setInboxSearchQueryState(val);
      if (IS_DEMO_MODE || !activeAcctKeyRef.current) return;
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
      if (!val.trim()) {
        loadInboxPage(1, { scope: inboxScopeRef.current, q: '' }).catch(() => {});
        return;
      }
      searchTimerRef.current = setTimeout(() => {
        searchTimerRef.current = null;
        loadInboxPage(1, { scope: inboxScopeRef.current, q: val.trim() }).catch(() => {});
      }, 220);
    },
    [loadInboxPage]
  );

  const editMessage = useCallback(
    async (convId, msgId, newBody) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current || activeConversation?.id);
      const targetMsgId = toIdStr(msgId);
      const rawText = typeof newBody === 'string' ? newBody : '';
      const trimmed = rawText.trim();
      if (!targetConvId || !targetMsgId || !trimmed) return null;
      if (rawText.length > MAX_CHAT_MESSAGE_LENGTH) {
        setChatStatus((prev) => ({
          ...prev,
          actionError: `Message cannot exceed ${MAX_CHAT_MESSAGE_LENGTH} characters.`
        }));
        return null;
      }

      if (IS_DEMO_MODE) {
        const preview = trimmed.replace(/\s+/g, ' ').slice(0, 120);
        setDemoConversations((prev) =>
          prev.map((c) => {
            if (c.id !== targetConvId) return c;
            return {
              ...c,
              messages: (c.messages || []).map((m) => {
                if (m.id === targetMsgId && !m.deletedForEveryone) {
                  return {
                    ...m,
                    text: rawText,
                    body: rawText,
                    isEdited: true,
                    editedAt: new Date().toISOString()
                  };
                }
                if (m.replyTo?.messageId === targetMsgId) {
                  return { ...m, replyTo: { ...m.replyTo, preview } };
                }
                return m;
              })
            };
          })
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;
      const currentMsg = (messagesByConvIdRef.current[targetConvId]?.items || []).find(
        (m) => toIdStr(m.id) === targetMsgId
      );
      const expectedMutationRev = currentMsg?.mutationRev ?? null;

      try {
        const res = await chatApi.editMessage(targetConvId, targetMsgId, rawText, {
          expectedMutationRev
        });
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const mappedConv = res?.conversation
          ? mapBackendConversation(res.conversation, viewerId)
          : null;
        if (mappedConv) upsertMappedConversation(mappedConv);
        if (res?.message) {
          const mappedMsg = mapBackendMessage(
            res.message,
            viewerId,
            mappedConv?.otherParticipantLastReadSeq ?? 0
          );
          if (mappedMsg) {
            const newPreview = String(mappedMsg.body || '').replace(/\s+/g, ' ').trim().slice(0, 120);
            setMessagesByConvId((prev) => {
              const curr = prev[targetConvId] || createInitialThreadState();
              const merged = mergeBackendMessages(curr.items, [mappedMsg]).map((m) =>
                m.replyTo?.messageId === targetMsgId
                  ? { ...m, replyTo: { ...m.replyTo, preview: newPreview, status: 'available' } }
                  : m
              );
              return { ...prev, [targetConvId]: { ...curr, items: merged } };
            });
          }
        }
        if (res?.latestMutationRev != null) {
          cloudMutationRevWatermarkRef.current.set(
            targetConvId,
            Math.max(
              cloudMutationRevWatermarkRef.current.get(targetConvId) || 0,
              Number(res.latestMutationRev)
            )
          );
        }
        return res?.message || true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        throw err;
      }
    },
    [activeConversation?.id, handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const deleteMessageForMe = useCallback(
    async (convId, msgId) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current || activeConversation?.id);
      const targetMsgId = toIdStr(msgId);
      if (!targetConvId || !targetMsgId) return null;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) => {
            if (c.id !== targetConvId) return c;
            const remaining = (c.messages || [])
              .filter((m) => m.id !== targetMsgId)
              .map((m) =>
                m.replyTo?.messageId === targetMsgId
                  ? {
                      ...m,
                      replyTo: {
                        ...m.replyTo,
                        status: 'unavailable',
                        preview: 'Original message unavailable.'
                      }
                    }
                  : m
              );
            return { ...c, messages: remaining };
          })
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.deleteMessage(targetConvId, targetMsgId, { scope: 'me' });
        if (!isCurrentScope(epoch, expectedKey)) return null;
        if (res?.conversation) {
          upsertMappedConversation(mapBackendConversation(res.conversation, viewerId));
        }
        if (res?.totalUnreadMessages !== undefined || res?.unreadConversationsCount !== undefined) {
          setUnreadSummary({
            totalUnreadMessages: Number(res.totalUnreadMessages ?? 0),
            unreadConversationsCount: Number(res.unreadConversationsCount ?? 0)
          });
        }
        setMessagesByConvId((prev) => {
          const curr = prev[targetConvId];
          if (!curr) return prev;
          const nextItems = curr.items
            .filter((m) => toIdStr(m.id) !== targetMsgId)
            .map((m) =>
              m.replyTo?.messageId === targetMsgId
                ? {
                    ...m,
                    replyTo: {
                      ...m.replyTo,
                      status: 'unavailable',
                      preview: 'Original message unavailable.'
                    }
                  }
                : m
            );
          return { ...prev, [targetConvId]: { ...curr, items: nextItems } };
        });
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        throw err;
      }
    },
    [activeConversation?.id, handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const deleteMessageForEveryone = useCallback(
    async (convId, msgId) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current || activeConversation?.id);
      const targetMsgId = toIdStr(msgId);
      if (!targetConvId || !targetMsgId) return null;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) => {
            if (c.id !== targetConvId) return c;
            return {
              ...c,
              messages: (c.messages || []).map((m) => {
                if (m.id === targetMsgId) {
                  return {
                    ...m,
                    body: '',
                    text: '',
                    deletedForEveryone: true,
                    reactions: [],
                    myReactions: [],
                    reactionCounts: {},
                    replyTo: null,
                    isEdited: false
                  };
                }
                if (m.replyTo?.messageId === targetMsgId) {
                  return {
                    ...m,
                    replyTo: {
                      ...m.replyTo,
                      status: 'deleted',
                      preview: 'Original message deleted.'
                    }
                  };
                }
                return m;
              })
            };
          })
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.deleteMessage(targetConvId, targetMsgId, { scope: 'everyone' });
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const mappedConv = res?.conversation
          ? mapBackendConversation(res.conversation, viewerId)
          : null;
        if (mappedConv) upsertMappedConversation(mappedConv);
        const mappedMsg = res?.message
          ? mapBackendMessage(
              res.message,
              viewerId,
              mappedConv?.otherParticipantLastReadSeq ?? 0
            )
          : null;
        setMessagesByConvId((prev) => {
          const curr = prev[targetConvId];
          if (!curr) return prev;
          const base = mappedMsg ? mergeBackendMessages(curr.items, [mappedMsg]) : curr.items;
          const updated = base.map((m) =>
            m.replyTo?.messageId === targetMsgId
              ? {
                  ...m,
                  replyTo: {
                    ...m.replyTo,
                    status: 'deleted',
                    preview: 'Original message deleted.'
                  }
                }
              : m
          );
          return { ...prev, [targetConvId]: { ...curr, items: updated } };
        });
        if (res?.latestMutationRev != null) {
          cloudMutationRevWatermarkRef.current.set(
            targetConvId,
            Math.max(
              cloudMutationRevWatermarkRef.current.get(targetConvId) || 0,
              Number(res.latestMutationRev)
            )
          );
        }
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        throw err;
      }
    },
    [activeConversation?.id, handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const clearConversation = useCallback(
    async (convId) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current || activeConversation?.id);
      if (!targetConvId) return null;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) =>
            c.id === targetConvId
              ? { ...c, messages: [], unreadCount: 0, cleared: true }
              : c
          )
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.clearConversation(targetConvId);
        if (!isCurrentScope(epoch, expectedKey)) return null;
        if (res?.conversation) {
          upsertMappedConversation(mapBackendConversation(res.conversation, viewerId));
        }
        if (res?.totalUnreadMessages !== undefined || res?.unreadConversationsCount !== undefined) {
          setUnreadSummary({
            totalUnreadMessages: Number(res.totalUnreadMessages ?? 0),
            unreadConversationsCount: Number(res.unreadConversationsCount ?? 0)
          });
        }
        setMessagesByConvId((prev) => ({
          ...prev,
          [targetConvId]: {
            ...createInitialThreadState(),
            loadedInitial: true
          }
        }));
        setPendingByConvId((prev) => {
          if (!prev[targetConvId]) return prev;
          const next = { ...prev };
          delete next[targetConvId];
          return next;
        });
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        throw err;
      }
    },
    [activeConversation?.id, handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const setConversationArchived = useCallback(
    async (convId, archived) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current || activeConversation?.id);
      if (!targetConvId) return null;
      const flag = Boolean(archived);

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) => (c.id === targetConvId ? { ...c, archived: flag } : c))
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.setConversationArchived(targetConvId, flag);
        if (!isCurrentScope(epoch, expectedKey)) return null;
        if (res?.conversation) {
          const mapped = mapBackendConversation(res.conversation, viewerId);
          setActiveConversationDetail((prev) => (prev?.id === mapped.id ? mapped : prev));
          setBackendConversations((prev) => {
            const matchesCurrentScope =
              (inboxScopeRef.current === 'archived' && mapped.archived) ||
              (inboxScopeRef.current === 'active' && !mapped.archived);
            if (!matchesCurrentScope) {
              return prev.filter((c) => c.id !== mapped.id);
            }
            const idx = prev.findIndex((c) => c.id === mapped.id);
            if (idx === -1) return sortConversationsDeterministic([mapped, ...prev]);
            const next = [...prev];
            next[idx] = { ...next[idx], ...mapped };
            return sortConversationsDeterministic(next);
          });
        }
        loadInboxPage(1, { silent: true }).catch(() => {});
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        throw err;
      }
    },
    [activeConversation?.id, handleApiErrorSideEffects, isCurrentScope, loadInboxPage, setDemoConversations]
  );

  const archiveConversation = useCallback(
    (convId) => setConversationArchived(convId, true),
    [setConversationArchived]
  );
  const unarchiveConversation = useCallback(
    (convId) => setConversationArchived(convId, false),
    [setConversationArchived]
  );

  const chatValue = useMemo(
    () => ({
      conversations,
      activeConversation,
      activeConversationId,
      isOpen,
      isMinimized,
      unreadTotal,
      unreadConversationsCount,
      composerDraft,
      setComposerDraft,
      inboxPagination,
      inboxScope,
      setInboxScope,
      inboxSearchQuery,
      setInboxSearchQuery,
      inboxCounts,
      chatStatus,
      openChatWithItem,
      openConversation,
      openInbox,
      closeChat,
      toggleChat,
      toggleMinimize,
      sendMessage,
      editMessage,
      deleteMessageForMe,
      deleteMessageForEveryone,
      clearConversation,
      archiveConversation,
      unarchiveConversation,
      retryMessage,
      dismissFailedMessage,
      toggleReaction,
      loadOlderMessages,
      loadMoreConversations,
      refreshInbox,
      reportViewportNearBottom,
      clearAllChats,
      clearChatActionError
    }),
    [
      conversations,
      activeConversation,
      activeConversationId,
      isOpen,
      isMinimized,
      unreadTotal,
      unreadConversationsCount,
      composerDraft,
      setComposerDraft,
      inboxPagination,
      inboxScope,
      setInboxScope,
      inboxSearchQuery,
      setInboxSearchQuery,
      inboxCounts,
      chatStatus,
      openChatWithItem,
      openConversation,
      openInbox,
      closeChat,
      toggleChat,
      toggleMinimize,
      sendMessage,
      editMessage,
      deleteMessageForMe,
      deleteMessageForEveryone,
      clearConversation,
      archiveConversation,
      unarchiveConversation,
      retryMessage,
      dismissFailedMessage,
      toggleReaction,
      loadOlderMessages,
      loadMoreConversations,
      refreshInbox,
      reportViewportNearBottom,
      clearAllChats,
      clearChatActionError
    ]
  );

  const activeParticipantLabel = activeConversation?.participant
    ? activeConversation.participant.shortName || activeConversation.participant.name || 'Conversations'
    : activeConversation
      ? 'Conversations'
      : null;

  const chatSummaryValue = useMemo(
    () => ({
      isOpen,
      isMinimized,
      unreadTotal,
      unreadConversationsCount,
      activeParticipantLabel,
      openChatWithItem,
      openConversation,
      openInbox,
      closeChat,
      toggleChat,
      toggleMinimize
    }),
    [
      isOpen,
      isMinimized,
      unreadTotal,
      unreadConversationsCount,
      activeParticipantLabel,
      openChatWithItem,
      openConversation,
      openInbox,
      closeChat,
      toggleChat,
      toggleMinimize
    ]
  );

  return (
    <ChatSummaryContext.Provider value={chatSummaryValue}>
      <ChatContext.Provider value={chatValue}>{children}</ChatContext.Provider>
    </ChatSummaryContext.Provider>
  );
}
