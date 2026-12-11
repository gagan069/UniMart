import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useAuth } from './authContextState.js';
import { getAccountKey } from '../lib/accountStorage.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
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
  const [inboxScope, setInboxScopeState] = useState('active');
  const [inboxSearchQuery, setInboxSearchQueryState] = useState('');
  const [inboxCounts, setInboxCounts] = useState({
    archivedCount: 0,
    archivedUnreadCount: 0,
    searchTruncated: false
  });
  const [messagesByConvId, setMessagesByConvId] = useState({});
  const [pendingByConvId, setPendingByConvId] = useState({});
  const [unreadSummary, setUnreadSummary] = useState({
    totalUnreadMessages: 0,
    unreadConversationsCount: 0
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
  const inboxScopeRef = useRef(inboxScope);
  const inboxSearchQueryRef = useRef(inboxSearchQuery);
  const searchTimerRef = useRef(null);
  useEffect(() => {
    inboxScopeRef.current = inboxScope;
    inboxSearchQueryRef.current = inboxSearchQuery;
  }, [inboxScope, inboxSearchQuery]);
  useEffect(() => {
    return () => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
    };
  }, []);
  const messagesByConvIdRef = useRef(messagesByConvId);
  const pendingByConvIdRef = useRef(pendingByConvId);
  const conversationsRef = useRef(backendConversations);
  const selectionTokenRef = useRef(0);
  const inFlightOpenByListingRef = useRef(new Map());
  const pollAbortRef = useRef(null);
  const pollTimerRef = useRef(null);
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
    setInboxScopeState('active');
    setInboxSearchQueryState('');
    setInboxCounts({ archivedCount: 0, archivedUnreadCount: 0, searchTruncated: false });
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
    async (
      page = 1,
      {
        append = false,
        silent = false,
        signal,
        scope = inboxScopeRef.current,
        q = inboxSearchQueryRef.current
      } = {}
    ) => {
      if (IS_DEMO_MODE || !activeAcctKeyRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current?.id;
      const safeScope = scope === 'archived' ? 'archived' : scope === 'all' ? 'all' : 'active';
      const safeQ = typeof q === 'string' ? q.trim() : '';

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
          scope: safeScope,
          q: safeQ,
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
        const mappedMsgs = (Array.isArray(msgRes?.items) ? msgRes.items : [])
          .map((m) => mapBackendMessage(m, viewerId, otherLastReadSeq))
          .filter(Boolean);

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
    async (cid, { signal, includeReactionWindow = false } = {}) => {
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
        const batch = (Array.isArray(pageRes?.items) ? pageRes.items : [])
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

      // Periodically refresh currently loaded messages so reactions/receipts update live.
      // When >100 messages are loaded, also rotate 1 bounded older chunk of 100 across loaded history.
      let refreshedWindowMapped = [];
      if (includeReactionWindow && existingThread.items.length > 0) {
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
      if (combinedIncoming.length > 0 || latestOtherReadSeq > 0) {
        setMessagesByConvId((prev) => {
          const curr = prev[cid] || createInitialThreadState();
          const merged = mergeBackendMessages(curr.items, combinedIncoming, latestOtherReadSeq, {
            preserveReactionForMessage: (msgId) => {
              const msgKey = `${cid}:${msgId}`;
              return (confirmedReactionEpochByMsgRef.current.get(msgKey) || 0) > (pollStartReactionEpochs.get(msgKey) || 0);
            }
          });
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
      if (IS_DEMO_MODE) return;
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
    if (IS_DEMO_MODE) return;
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
        await pollActiveConversation(activeCid, {
          signal: controller.signal,
          includeReactionWindow: tickCount > 1 && tickCount % 2 === 0
        });
        if (!ownsCycle()) return;
        await fetchUnreadCount({ signal: controller.signal });
        if (!ownsCycle()) return;
        if (tickCount === 1 || tickCount % 3 === 0) {
          await loadInboxPage(1, { silent: true, signal: controller.signal });
        }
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
    if (IS_DEMO_MODE) return undefined;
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
    if (IS_DEMO_MODE) return undefined;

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

      // BACKEND MODE: Create or retrieve persistent listing-specific conversation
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
        loadInitialHistory(cid, { force: !messagesByConvIdRef.current[cid]?.loadedInitial });
      }
    },
    [demoMarkAsRead, loadInitialHistory]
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
        if (activeConversationIdRef.current) {
          loadInitialHistory(activeConversationIdRef.current);
        }
      }
    }
  }, [loadInboxPage, loadInitialHistory]);

  const reconcileConfirmedSend = useCallback(
    ({ cid, mappedConv, mappedMsg, clientMessageId }) => {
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
      const replyTarget = options?.replyTo && options.replyTo.messageId ? options.replyTo : null;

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
          readReceipt: 'Sent',
          replyTo: replyTarget
            ? {
                messageId: toIdStr(replyTarget.messageId),
                senderName: replyTarget.senderName || 'Student',
                status: 'available',
                preview: String(replyTarget.body || '').slice(0, 120)
              }
            : null
        };

        setDemoConversations((prev) =>
          prev.map((c) =>
            c.id === targetConvId
              ? { ...c, archived: false, lastUpdated: Date.now(), messages: [...c.messages, userMsg] }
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
        replyTo: replyTarget
          ? {
              messageId: toIdStr(replyTarget.messageId),
              senderName: replyTarget.senderName || 'Student',
              status: 'available',
              preview: String(replyTarget.body || '').slice(0, 120)
            }
          : null,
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
      const targetConvId = toIdStr(convId || activeConversationIdRef.current);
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
        const editedAt = new Date().toISOString();
        setDemoConversations((prev) =>
          prev.map((c) => {
            if (toIdStr(c.id) !== targetConvId) return c;
            return {
              ...c,
              messages: (c.messages || []).map((m) =>
                toIdStr(m.id) === targetMsgId
                  ? { ...m, text: trimmed, body: trimmed, isEdited: true, editedAt }
                  : m
              )
            };
          })
        );
        return { id: targetMsgId, body: trimmed, text: trimmed, isEdited: true, editedAt };
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;
      const currentMsg = (messagesByConvIdRef.current[targetConvId]?.items || []).find(
        (m) => toIdStr(m.id) === targetMsgId
      );

      try {
        const res = await chatApi.editMessage({
          conversationId: targetConvId,
          messageId: targetMsgId,
          body: rawText,
          expectedMutationRev: currentMsg?.mutationRev ?? undefined
        });
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const mappedConv = res?.conversation ? mapBackendConversation(res.conversation, viewerId) : null;
        const mappedMsg = res?.message
          ? mapBackendMessage(res.message, viewerId, mappedConv?.otherParticipantLastReadSeq ?? 0)
          : null;
        if (mappedMsg) {
          setMessagesByConvId((prev) => {
            const existing = prev[targetConvId] || { items: [] };
            return {
              ...prev,
              [targetConvId]: {
                ...existing,
                items: mergeBackendMessages(
                  existing.items || [],
                  [mappedMsg],
                  mappedConv?.otherParticipantLastReadSeq ?? 0
                )
              }
            };
          });
        }
        if (mappedConv) upsertMappedConversation(mappedConv);
        return mappedMsg;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        setChatStatus((prev) => ({
          ...prev,
          actionError: buildErrorNotice(err, 'Failed to edit message.')
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return null;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const deleteMessageForMe = useCallback(
    async (convId, msgId) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current);
      const targetMsgId = toIdStr(msgId);
      if (!targetConvId || !targetMsgId) return false;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) =>
            toIdStr(c.id) !== targetConvId
              ? c
              : { ...c, messages: (c.messages || []).filter((m) => toIdStr(m.id) !== targetMsgId) }
          )
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return false;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.deleteMessage({
          conversationId: targetConvId,
          messageId: targetMsgId,
          scope: 'me'
        });
        if (!isCurrentScope(epoch, expectedKey)) return false;
        setMessagesByConvId((prev) => {
          const existing = prev[targetConvId];
          if (!existing) return prev;
          return {
            ...prev,
            [targetConvId]: {
              ...existing,
              items: (existing.items || []).filter((m) => toIdStr(m.id) !== targetMsgId)
            }
          };
        });
        if (res?.conversation) {
          upsertMappedConversation(mapBackendConversation(res.conversation, viewerId));
        }
        if (res?.totalUnreadMessages !== undefined) {
          setUnreadSummary({
            totalUnreadMessages: Math.max(0, Number(res.totalUnreadMessages || 0)),
            unreadConversationsCount: Math.max(0, Number(res.unreadConversationsCount || 0))
          });
        }
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return false;
        setChatStatus((prev) => ({
          ...prev,
          actionError: buildErrorNotice(err, 'Failed to delete message.')
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return false;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const deleteMessageForEveryone = useCallback(
    async (convId, msgId) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current);
      const targetMsgId = toIdStr(msgId);
      if (!targetConvId || !targetMsgId) return null;

      if (IS_DEMO_MODE) {
        const deletedAt = new Date().toISOString();
        setDemoConversations((prev) =>
          prev.map((c) => {
            if (toIdStr(c.id) !== targetConvId) return c;
            return {
              ...c,
              messages: (c.messages || []).map((m) =>
                toIdStr(m.id) === targetMsgId
                  ? { ...m, deletedForEveryone: true, deletedAt, text: '', body: '', reactions: [], myReactions: [], reactionCounts: {}, isEdited: false, replyTo: null }
                  : m
              )
            };
          })
        );
        return { id: targetMsgId, deletedForEveryone: true };
      }

      if (!activeAcctKeyRef.current || !userRef.current) return null;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.deleteMessage({
          conversationId: targetConvId,
          messageId: targetMsgId,
          scope: 'everyone'
        });
        if (!isCurrentScope(epoch, expectedKey)) return null;
        const mappedConv = res?.conversation ? mapBackendConversation(res.conversation, viewerId) : null;
        const mappedMsg = res?.message
          ? mapBackendMessage(res.message, viewerId, mappedConv?.otherParticipantLastReadSeq ?? 0)
          : null;
        if (mappedMsg) {
          setMessagesByConvId((prev) => {
            const existing = prev[targetConvId] || { items: [] };
            return {
              ...prev,
              [targetConvId]: {
                ...existing,
                items: mergeBackendMessages(
                  existing.items || [],
                  [mappedMsg],
                  mappedConv?.otherParticipantLastReadSeq ?? 0
                )
              }
            };
          });
        }
        if (mappedConv) upsertMappedConversation(mappedConv);
        return mappedMsg;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return null;
        setChatStatus((prev) => ({
          ...prev,
          actionError: buildErrorNotice(err, 'Failed to delete message for everyone.')
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return null;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const clearConversation = useCallback(
    async (convId) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current);
      if (!targetConvId) return false;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) =>
            toIdStr(c.id) !== targetConvId
              ? c
              : { ...c, messages: [], clearedThroughSeq: Math.max(1, Number(c.clearedThroughSeq || 0) + 1) }
          )
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return false;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.clearConversation(targetConvId);
        if (!isCurrentScope(epoch, expectedKey)) return false;
        setMessagesByConvId((prev) => ({
          ...prev,
          [targetConvId]: {
            ...(prev[targetConvId] || {}),
            items: [],
            hasMore: false,
            nextCursor: null,
            loading: false,
            loadingMore: false,
            error: null
          }
        }));
        if (res?.conversation) {
          upsertMappedConversation(mapBackendConversation(res.conversation, viewerId));
        }
        if (res?.totalUnreadMessages !== undefined) {
          setUnreadSummary({
            totalUnreadMessages: Math.max(0, Number(res.totalUnreadMessages || 0)),
            unreadConversationsCount: Math.max(0, Number(res.unreadConversationsCount || 0))
          });
        }
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return false;
        setChatStatus((prev) => ({
          ...prev,
          actionError: buildErrorNotice(err, 'Failed to clear chat.')
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return false;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, setDemoConversations, upsertMappedConversation]
  );

  const setConversationArchivedState = useCallback(
    async (convId, archived) => {
      const targetConvId = toIdStr(convId || activeConversationIdRef.current);
      if (!targetConvId) return false;

      if (IS_DEMO_MODE) {
        setDemoConversations((prev) =>
          prev.map((c) => (toIdStr(c.id) === targetConvId ? { ...c, archived: Boolean(archived) } : c))
        );
        return true;
      }

      if (!activeAcctKeyRef.current || !userRef.current) return false;
      const epoch = accountEpochRef.current;
      const expectedKey = activeAcctKeyRef.current;
      const viewerId = userRef.current.id;

      try {
        const res = await chatApi.setConversationArchived(targetConvId, Boolean(archived));
        if (!isCurrentScope(epoch, expectedKey)) return false;
        if (res?.conversation) {
          upsertMappedConversation(mapBackendConversation(res.conversation, viewerId));
        }
        loadInboxPage(1, { silent: true, scope: inboxScopeRef.current, q: inboxSearchQueryRef.current }).catch(() => {});
        return true;
      } catch (err) {
        if (!isCurrentScope(epoch, expectedKey)) return false;
        setChatStatus((prev) => ({
          ...prev,
          actionError: buildErrorNotice(err, archived ? 'Failed to archive chat.' : 'Failed to unarchive chat.')
        }));
        handleApiErrorSideEffects(err, epoch, expectedKey, { silent: false });
        return false;
      }
    },
    [handleApiErrorSideEffects, isCurrentScope, loadInboxPage, setDemoConversations, upsertMappedConversation]
  );

  const archiveConversation = useCallback(
    (convId) => setConversationArchivedState(convId, true),
    [setConversationArchivedState]
  );
  const unarchiveConversation = useCallback(
    (convId) => setConversationArchivedState(convId, false),
    [setConversationArchivedState]
  );

  const demoInboxCounts = useMemo(() => {
    if (!IS_DEMO_MODE) return inboxCounts;
    const archivedList = (chatStore.conversations || []).filter((c) => Boolean(c.archived));
    return {
      archivedCount: archivedList.length,
      archivedUnreadCount: archivedList.reduce((acc, c) => acc + Math.max(0, Number(c.unreadCount || 0)), 0),
      searchTruncated: false
    };
  }, [chatStore.conversations, inboxCounts]);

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
      inboxCounts: IS_DEMO_MODE ? demoInboxCounts : inboxCounts,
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
      demoInboxCounts,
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
