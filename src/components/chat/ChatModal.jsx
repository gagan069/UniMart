import React, { useState, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useSelector } from 'react-redux';
import { useChat } from '../../context/chatContextState.js';
import { useAuth } from '../../context/authContextState.js';
import { selectAllListings, selectListingsStatus } from '../../store/selectors.js';
import { canViewListingDetails } from '../../lib/listingUtils.js';
import { IS_DEMO_MODE } from '../../lib/demoMode.js';
import { MAX_CHAT_MESSAGE_LENGTH, SUPPORTED_CHAT_REACTIONS } from '../../api/chatMapper.js';
import { useFocusTrap } from '../../hooks/useFocusTrap.js';
import { formatCount } from '../../lib/formatters.js';
import ListingImage from '../ListingImage.jsx';
import ReportModal from '../ReportModal.jsx';
import './Chat.css';

export default function ChatModal() {
  const {
    isOpen,
    isMinimized,
    activeConversation,
    conversations,
    composerDraft,
    setComposerDraft,
    inboxPagination,
    inboxScope,
    setInboxScope,
    inboxSearchQuery,
    setInboxSearchQuery,
    inboxCounts,
    chatStatus,
    closeChat,
    openConversation,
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
    clearChatActionError
  } = useChat();

  const { user } = useAuth() || {};
  const allListings = useSelector(selectAllListings);
  const listingsStatus = useSelector(selectListingsStatus);

  const inputText = composerDraft || '';
  const setInputText = setComposerDraft;
  const searchQuery = inboxSearchQuery || '';
  const setSearchQuery = setInboxSearchQuery;
  const [showSearch, setShowSearch] = useState(false);
  const [showListingDetails, setShowListingDetails] = useState(false);
  const [isExitingListing, setIsExitingListing] = useState(false);
  const [selectedReactionMessageId, setSelectedReactionMessageId] = useState(null);
  const [replyToMsg, setReplyToMsg] = useState(null);
  const [editingMsg, setEditingMsg] = useState(null);
  const [actionMenuMsg, setActionMenuMsg] = useState(null);
  const [confirmModal, setConfirmModal] = useState(null);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [reportSellerTarget, setReportSellerTarget] = useState(null);
  const [copyNotice, setCopyNotice] = useState(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [mobileView, setMobileView] = useState(() => (activeConversation ? 'chat' : 'list'));
  const [prevConvId, setPrevConvId] = useState(() => activeConversation?.id || null);

  const messagesEndRef = useRef(null);
  const streamRef = useRef(null);
  const exitDetailsTimerRef = useRef(null);
  const chatWindowRef = useRef(null);
  const composerInputRef = useRef(null);
  const headerMenuRef = useRef(null);
  const msgNodeRefs = useRef(new Map());
  const longPressTimerRef = useRef(null);
  const longPressOriginRef = useRef(null);
  const longPressFiredRef = useRef(false);
  const copyNoticeTimerRef = useRef(null);
  const highlightTimerRef = useRef(null);
  const lastNewestMessageKeyRef = useRef(null);
  const prevStreamConvIdRef = useRef(null);
  const isNearBottomLocalRef = useRef(true);

  useFocusTrap(Boolean(isOpen && !isMinimized), chatWindowRef);

  // Sync mobile view and clear transient per-thread UI state when activeConversation changes
  const currentConvId = activeConversation?.id || null;
  if (currentConvId !== prevConvId) {
    setPrevConvId(currentConvId);
    setMobileView(currentConvId ? 'chat' : 'list');
    setReplyToMsg(null);
    setEditingMsg(null);
    setActionMenuMsg(null);
    setConfirmModal(null);
    setShowHeaderMenu(false);
    setSelectedReactionMessageId(null);
  }

  useEffect(() => {
    return () => {
      if (exitDetailsTimerRef.current) clearTimeout(exitDetailsTimerRef.current);
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!showHeaderMenu) return undefined;
    const handleOutside = (e) => {
      if (headerMenuRef.current && !headerMenuRef.current.contains(e.target)) {
        setShowHeaderMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
    };
  }, [showHeaderMenu]);

  const closeListingDetails = () => {
    setIsExitingListing(true);
    if (exitDetailsTimerRef.current) clearTimeout(exitDetailsTimerRef.current);
    exitDetailsTimerRef.current = setTimeout(() => {
      setShowListingDetails(false);
      setIsExitingListing(false);
    }, 260);
  };

  // Lock background body scroll and handle Escape key when chat modal is open
  useEffect(() => {
    if (!isOpen || isMinimized) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (confirmModal) {
          if (!actionBusy) setConfirmModal(null);
        } else if (actionMenuMsg) {
          setActionMenuMsg(null);
        } else if (showHeaderMenu) {
          setShowHeaderMenu(false);
        } else if (editingMsg || replyToMsg) {
          if (editingMsg) setInputText('');
          setEditingMsg(null);
          setReplyToMsg(null);
        } else if (showListingDetails) {
          closeListingDetails();
        } else {
          closeChat();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, isMinimized, showListingDetails, closeChat, confirmModal, actionBusy, actionMenuMsg, showHeaderMenu, editingMsg, replyToMsg, setInputText]);

  const toggleListingDetails = () => {
    if (showListingDetails) {
      closeListingDetails();
    } else {
      setIsExitingListing(false);
      setShowListingDetails(true);
    }
  };

  // Auto scroll to bottom only on thread switch or when near bottom and newest tail message changes
  const activeMessages = activeConversation?.messages || [];
  const activeConvId = activeConversation?.id || null;
  const newestMsg = activeMessages.length > 0 ? activeMessages[activeMessages.length - 1] : null;
  const newestMessageKey = newestMsg ? `${newestMsg.id || newestMsg.clientMessageId || ''}:${activeMessages.length}` : 'empty';

  useEffect(() => {
    if (!activeConvId || !isOpen || isMinimized) return;
    const convSwitched = prevStreamConvIdRef.current !== activeConvId;
    const tailChanged = lastNewestMessageKeyRef.current !== newestMessageKey;
    prevStreamConvIdRef.current = activeConvId;
    lastNewestMessageKeyRef.current = newestMessageKey;

    if (convSwitched) {
      isNearBottomLocalRef.current = true;
      if (reportViewportNearBottom) reportViewportNearBottom(true);
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
      return;
    }

    if (tailChanged && isNearBottomLocalRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [activeConvId, isOpen, isMinimized, newestMessageKey, reportViewportNearBottom]);

  if (!isOpen || isMinimized) {
    return null;
  }

  const conv = activeConversation;
  const userInitial = user?.name ? user.name.charAt(0).toUpperCase() : 'G';
  const liveItem = conv?.listing?.id
    ? allListings.find((l) => String(l.id) === String(conv.listing.id))
    : null;
  const liveAccess = liveItem ? canViewListingDetails(liveItem, user) : { allowed: false, reason: 'not_found' };

  const backendListingStatus = String(conv?.listing?.status || '').toLowerCase();
  const isBackendListingRemoved =
    !IS_DEMO_MODE && Boolean(conv?.listing?.removed || backendListingStatus === 'removed');
  const isBackendListingSold = !IS_DEMO_MODE && backendListingStatus === 'sold';
  const isBackendListingUnavailable =
    !IS_DEMO_MODE &&
    Boolean(conv?.listing) &&
    (isBackendListingRemoved || (Boolean(conv?.listing?.unavailable) && !isBackendListingSold));

  const isLiveAccessible = IS_DEMO_MODE
    ? Boolean(liveItem && liveAccess.allowed)
    : Boolean(conv?.listing?.canViewDetails);
  const isListingUnavailable = IS_DEMO_MODE
    ? Boolean(conv?.listing) && listingsStatus === 'succeeded' && !isLiveAccessible
    : isBackendListingUnavailable;
  const isListingSold = IS_DEMO_MODE
    ? isLiveAccessible
      ? liveItem.status === 'sold'
      : conv?.listing?.status === 'Sold'
    : isBackendListingSold;

  const canSendInConv = IS_DEMO_MODE
    ? true
    : conv?.canSendMessages !== undefined
      ? Boolean(conv.canSendMessages)
      : !isBackendListingRemoved;
  const sendDisabledReason =
    conv?.sendDisabledReason ||
    (isBackendListingRemoved
      ? 'This listing was removed. Past messages remain visible in read-only mode.'
      : null);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
    isNearBottomLocalRef.current = nearBottom;
    if (reportViewportNearBottom) {
      reportViewportNearBottom(nearBottom);
    }
  };

  const handleLoadOlder = async () => {
    if (!conv?.id || !loadOlderMessages) return;
    const el = streamRef.current;
    const prevScrollHeight = el ? el.scrollHeight : 0;
    const prevScrollTop = el ? el.scrollTop : 0;
    const loaded = await loadOlderMessages(conv.id);
    if (loaded && el) {
      requestAnimationFrame(() => {
        const heightDelta = el.scrollHeight - prevScrollHeight;
        if (heightDelta > 0) {
          el.scrollTop = prevScrollTop + heightDelta;
        }
      });
    }
  };

  const showCopyFeedback = (label) => {
    setCopyNotice(label);
    if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
    copyNoticeTimerRef.current = setTimeout(() => {
      setCopyNotice(null);
    }, 2200);
  };

  const handleCopyMessage = async (msg) => {
    const text = typeof (msg?.text ?? msg?.body) === 'string' ? (msg.text ?? msg.body) : '';
    if (!text || msg?.deletedForEveryone) return;
    if (navigator?.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        showCopyFeedback('Copied');
        return;
      } catch {
        // Fallback to execCommand below when Clipboard API permission is unavailable
      }
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      showCopyFeedback(copied ? 'Copied' : 'Unable to copy');
    } catch {
      showCopyFeedback('Unable to copy');
    }
  };

  const handleStartReply = (msg) => {
    if (!msg || msg.deletedForEveryone || !canSendInConv) return;
    const isMineMsg = msg.isMine !== undefined ? Boolean(msg.isMine) : msg.sender === 'user';
    setEditingMsg(null);
    setReplyToMsg({
      messageId: msg.id,
      senderName: isMineMsg ? 'You' : (msg.senderName || conv?.participant?.name || 'Student'),
      body: String(msg.text ?? msg.body ?? '').trim(),
      isMine: isMineMsg
    });
    setActionMenuMsg(null);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const handleStartEdit = (msg) => {
    const isMineMsg = msg?.isMine !== undefined ? Boolean(msg.isMine) : msg?.sender === 'user';
    if (!msg || !isMineMsg || msg.deletedForEveryone || !canSendInConv) return;
    setReplyToMsg(null);
    setEditingMsg({ id: msg.id, body: String(msg.text ?? msg.body ?? '') });
    setInputText(String(msg.text ?? msg.body ?? ''));
    setActionMenuMsg(null);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const handleJumpToMessage = (targetMessageId) => {
    if (!targetMessageId) return;
    const node = msgNodeRefs.current.get(String(targetMessageId));
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMsgId(String(targetMessageId));
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedMsgId(null);
    }, 1500);
  };

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleBubbleTouchStart = (e, msg, isPendingOrFailed) => {
    if (isPendingOrFailed) return;
    const touch = e.touches?.[0];
    if (!touch) return;
    longPressFiredRef.current = false;
    longPressOriginRef.current = { x: touch.clientX, y: touch.clientY };
    clearLongPressTimer();
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressFiredRef.current = true;
      setSelectedReactionMessageId(null);
      setActionMenuMsg({ msg });
    }, 450);
  };

  const handleBubbleTouchMove = (e) => {
    if (!longPressTimerRef.current || !longPressOriginRef.current) return;
    const touch = e.touches?.[0];
    if (!touch) return;
    const dx = Math.abs(touch.clientX - longPressOriginRef.current.x);
    const dy = Math.abs(touch.clientY - longPressOriginRef.current.y);
    if (dx > 10 || dy > 10) {
      clearLongPressTimer();
    }
  };

  const handleSend = async (e) => {
    e?.preventDefault();
    if (!canSendInConv || actionBusy) return;
    const trimmed = inputText.trim();
    if (!trimmed || inputText.length > MAX_CHAT_MESSAGE_LENGTH) return;
    if (editingMsg && conv) {
      setActionBusy(true);
      try {
        const updated = await editMessage(conv.id, editingMsg.id, IS_DEMO_MODE ? trimmed : inputText);
        if (updated) {
          setEditingMsg(null);
          setInputText('');
        }
      } finally {
        setActionBusy(false);
      }
      return;
    }
    sendMessage(IS_DEMO_MODE ? trimmed : inputText, replyToMsg ? { replyTo: replyToMsg } : undefined);
    setReplyToMsg(null);
    setInputText('');
    setSelectedReactionMessageId(null);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmModal || actionBusy) return;
    setActionBusy(true);
    try {
      if (confirmModal.type === 'delete-everyone') {
        await deleteMessageForEveryone(confirmModal.convId, confirmModal.msgId);
      } else if (confirmModal.type === 'clear-chat') {
        await clearConversation(confirmModal.convId);
        setReplyToMsg(null);
        setEditingMsg(null);
      }
      setConfirmModal(null);
    } finally {
      setActionBusy(false);
    }
  };

  // Filter loaded conversations (client-side refinement for Demo Mode and instant typing)
  const filteredConversations = conversations.filter((c) => {
    const wantArchived = inboxScope === 'archived';
    if (Boolean(c.archived) !== wantArchived) return false;
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    const nameMatch = c.participant?.name?.toLowerCase().includes(q) || c.participant?.displayName?.toLowerCase().includes(q);
    const titleMatch = c.listing?.title?.toLowerCase().includes(q);
    return nameMatch || titleMatch;
  });

  const displayListing = conv?.listing
    ? IS_DEMO_MODE && isLiveAccessible
      ? {
          ...conv.listing,
          title: liveItem.title,
          price: liveItem.price,
          origPrice: liveItem.origPrice,
          condition: liveItem.condition || conv.listing.condition,
          meetupSpot: liveItem.notes || liveItem.meetup_spot || conv.listing.meetupSpot,
          image: liveItem.image || (Array.isArray(liveItem.photos) && liveItem.photos[0]) || conv.listing.image,
          status: liveItem.status === 'sold' ? 'Sold' : 'Available'
        }
      : {
          ...conv.listing,
          status: isListingUnavailable
            ? 'Unavailable'
            : isListingSold
              ? 'Sold'
              : 'Available'
        }
    : null;

  const hasFloatingCompanion = !isFullScreen && showListingDetails && Boolean(displayListing);

  return (
    <div
      className={`unimart-airbnb-chat-backdrop ${isFullScreen ? 'is-fullscreen' : ''}`}
      onClick={isFullScreen ? undefined : closeChat}
      role="dialog"
      aria-modal="true"
      aria-label="Campus Chat"
    >
      {/* Floating Cluster / Stage */}
      <div className={`unimart-chat-floating-cluster ${hasFloatingCompanion ? 'has-companion' : ''} ${isFullScreen ? 'is-fullscreen' : ''}`}>
        {/* Floating or Full Screen Window Card */}
        <div
          ref={chatWindowRef}
          className={`unimart-airbnb-chat-window-card ${isFullScreen ? 'fullscreen' : ''} ${hasFloatingCompanion ? 'with-companion' : ''} ${!isFullScreen && isExitingListing ? 'shifting-back' : ''}`}
          onClick={(e) => e.stopPropagation()}
        >
        {/* ================= TOP NAVIGATION BAR (WINDOW HEADER) ================= */}
        <header className="unimart-chat-top-nav">
          {/* Left: UniMart Logo */}
          <div className="unimart-chat-nav-logo" title="UNIMART Campus Marketplace">
            <div className="unimart-chat-logo-icon">
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>
                local_mall
              </span>
            </div>
            <span className="unimart-chat-logo-text">unimart</span>
          </div>

          {/* Right: Actions */}
          <div className="unimart-chat-nav-right">
            <div className="unimart-chat-user-pill">
              <div className="unimart-chat-user-badge" title={user?.name || 'Student Account'}>
                {userInitial}
              </div>
              <button
                type="button"
                className="unimart-chat-menu-btn d-none d-md-flex"
                onClick={() => setIsFullScreen((prev) => !prev)}
                title={isFullScreen ? "Back to floating window" : "Full screen chatting"}
                aria-label={isFullScreen ? "Exit full screen" : "Full screen"}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isFullScreen ? 'close_fullscreen' : 'open_in_full'}
                </span>
              </button>
              <button
                type="button"
                className="unimart-chat-menu-btn"
                onClick={closeChat}
                title="Close chat"
                aria-label="Close chat"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  close
                </span>
              </button>
            </div>
          </div>
        </header>

        {/* ================= MAIN SPLIT CONTENT ================= */}
        <div className={`unimart-chat-split-body mobile-view-${mobileView}`}>
          {/* ----------------- LEFT SIDEBAR: PAST CONVERSATIONS ----------------- */}
          <aside className="unimart-chat-sidebar">
            <div className="unimart-chat-sidebar-header">
              <div className="d-flex align-items-center gap-2">
                <button
                  type="button"
                  className="unimart-chat-back-arrow-btn"
                  onClick={closeChat}
                  title="Close chat"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                    arrow_back
                  </span>
                </button>
                <h2 className="unimart-chat-sidebar-title">Messages</h2>
              </div>

              {user && (
                <button
                  type="button"
                  className="unimart-chat-circle-icon-btn"
                  onClick={() => setShowSearch((prev) => !prev)}
                  title="Search conversations"
                  aria-label="Search conversations"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>
                    search
                  </span>
                </button>
              )}
            </div>

            {user && (
              <div className="unimart-chat-scope-tabs" role="tablist" aria-label="Conversation folders">
                <button
                  type="button"
                  role="tab"
                  aria-selected={inboxScope !== 'archived'}
                  className={`unimart-chat-scope-tab ${inboxScope !== 'archived' ? 'active' : ''}`}
                  onClick={() => setInboxScope('active')}
                >
                  Chats
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inboxScope === 'archived'}
                  className={`unimart-chat-scope-tab ${inboxScope === 'archived' ? 'active' : ''}`}
                  onClick={() => setInboxScope('archived')}
                >
                  Archived
                  {(inboxCounts?.archivedCount > 0 || inboxCounts?.archivedUnreadCount > 0) && (
                    <span
                      className={`unimart-chat-scope-badge ${inboxCounts?.archivedUnreadCount > 0 ? 'has-unread' : ''}`}
                      title={inboxCounts?.archivedUnreadCount > 0 ? `${formatCount(inboxCounts.archivedUnreadCount, 'unread message')} in archived` : `${formatCount(inboxCounts.archivedCount, 'archived conversation')}`}
                    >
                      {inboxCounts?.archivedUnreadCount > 0 ? inboxCounts.archivedUnreadCount : inboxCounts.archivedCount}
                    </span>
                  )}
                </button>
              </div>
            )}

            {/* Search bar toggle */}
            {(showSearch || Boolean(searchQuery)) && (
              <div className="unimart-chat-search-container">
                <span className="material-symbols-outlined unimart-chat-search-magnifier">search</span>
                <input
                  type="text"
                  className="unimart-chat-search-field"
                  placeholder="Search by name or item..."
                  aria-label="Search conversations"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="unimart-chat-clear-search"
                    aria-label="Clear search"
                    onClick={() => setSearchQuery('')}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                  </button>
                )}
              </div>
            )}

            {/* Conversations List */}
            <div className="unimart-chat-sidebar-list">
              {!IS_DEMO_MODE && inboxPagination?.loading && conversations.length === 0 ? (
                <div className="unimart-chat-skeleton-list" role="status" aria-busy="true" aria-label="Loading campus conversations">
                  {[0, 1, 2, 3].map((idx) => (
                    <div key={idx} className="unimart-chat-skeleton-row" aria-hidden="true">
                      <div className="unimart-skeleton-block rounded-circle flex-shrink-0" style={{ width: '42px', height: '42px' }} />
                      <div className="d-flex flex-column gap-2 flex-grow-1" style={{ minWidth: 0 }}>
                        <div className="unimart-skeleton-block" style={{ height: '13px', width: '62%' }} />
                        <div className="unimart-skeleton-block" style={{ height: '11px', width: '84%' }} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : !IS_DEMO_MODE && inboxPagination?.error && conversations.length === 0 ? (
                <div className="unimart-chat-empty-sidebar">
                  <div className="unimart-chat-empty-icon-wrap">
                    <span className="material-symbols-outlined" style={{ fontSize: '28px' }}>wifi_off</span>
                  </div>
                  <h3 className="unimart-chat-empty-title">Unable to load messages</h3>
                  <p className="unimart-chat-empty-text">{inboxPagination.error}</p>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger rounded-pill mt-2"
                    onClick={() => refreshInbox && refreshInbox()}
                  >
                    Retry
                  </button>
                </div>
              ) : filteredConversations.length === 0 ? (
                <div className="unimart-chat-empty-sidebar">
                  <div className="unimart-chat-empty-icon-wrap">
                    <span className="material-symbols-outlined" style={{ fontSize: '28px' }}>
                      {user ? 'forum' : 'lock'}
                    </span>
                  </div>
                  <h3 className="unimart-chat-empty-title">
                    {!user
                      ? 'Sign in to chat'
                      : searchQuery.trim()
                        ? 'No matching conversations'
                        : inboxScope === 'archived'
                          ? 'No archived conversations'
                          : 'No conversations yet'}
                  </h3>
                  <p className="unimart-chat-empty-text">
                    {!user ? (
                      'Please sign in with your Chitkara account to start a conversation with campus sellers.'
                    ) : searchQuery.trim() ? (
                      `No ${inboxScope === 'archived' ? 'archived ' : ''}chats matched "${searchQuery.trim()}".`
                    ) : inboxScope === 'archived' ? (
                      'Archived chats appear here. You can unarchive them anytime.'
                    ) : (
                      <>
                        Browse items on the campus marketplace and click <strong>"Chat"</strong> on any card to contact a seller.
                      </>
                    )}
                  </p>
                  {!user ? (
                    <Link
                      to="/login"
                      className="btn btn-sm btn-danger rounded-pill mt-2 px-3"
                      onClick={closeChat}
                    >
                      Go to Sign In
                    </Link>
                  ) : searchQuery.trim() ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-dark rounded-pill mt-2"
                      onClick={() => setSearchQuery('')}
                    >
                      Clear search
                    </button>
                  ) : inboxScope === 'archived' ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-dark rounded-pill mt-2"
                      onClick={() => setInboxScope('active')}
                    >
                      Back to Chats
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-dark rounded-pill mt-2"
                      onClick={closeChat}
                    >
                      Browse Campus Marketplace
                    </button>
                  )}
                </div>
              ) : (
                filteredConversations.map((item) => {
                  const isActive = conv && conv.id === item.id;
                  const lastMsg = item.messages?.[item.messages.length - 1];

                  const isLastDeleted = Boolean(item.lastMessage?.deletedForEveryone || item.lastMessageDeleted || lastMsg?.deletedForEveryone);
                  const reactedMsg = isLastDeleted ? null : item.messages?.find((m) => !m.deletedForEveryone && m.reactions && m.reactions.length > 0);
                  const fallbackPreview = isLastDeleted
                    ? 'This message was deleted.'
                    : item.lastMessage?.preview ||
                      item.lastMessagePreview ||
                      (lastMsg ? lastMsg.text ?? lastMsg.body : '') ||
                      'No messages yet';
                  let snippet = fallbackPreview;
                  if (reactedMsg && reactedMsg.reactions?.includes('❤️')) {
                    const reactedText = (reactedMsg.text ?? reactedMsg.body ?? '').replace(/\n/g, ' ').substring(0, 30);
                    snippet = `Reacted ❤️ to "${reactedText}..."`;
                  }

                  return (
                    <div
                      key={item.id}
                      className={`unimart-chat-sidebar-item ${isActive ? 'active' : ''}`}
                      onClick={() => {
                        openConversation(item.id);
                        setMobileView('chat');
                      }}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openConversation(item.id);
                          setMobileView('chat');
                        }
                      }}
                    >
                      {/* Thumbnail / Avatar */}
                      <div className="unimart-chat-item-thumb-wrap">
                        {item.listing?.image ? (
                          <ListingImage
                            src={item.listing.image}
                            alt={item.listing.title}
                            className="unimart-chat-item-thumb"
                            fallbackIcon="storefront"
                            iconSize={20}
                          />
                        ) : (
                          <div
                            className="unimart-chat-item-fallback-thumb"
                            style={{ backgroundColor: item.participant?.avatarBg || '#70182c' }}
                          >
                            {item.participant?.avatar || 'S'}
                          </div>
                        )}
                      </div>

                      {/* Content: Main = Product Name (bold), Sub = Seller Name (light) */}
                      <div className="unimart-chat-item-details">
                        <div className="unimart-chat-item-row-top">
                          <span className="unimart-chat-item-sublabel">
                            {item.listing?.category || 'Campus Marketplace'}
                          </span>
                          <span className="unimart-chat-item-date">
                            {item.listing?.dateLabel || item.activityTimeLabel || (lastMsg ? lastMsg.date || lastMsg.timestamp : '')}
                          </span>
                        </div>

                        {/* Product Name as Main Title in Bold */}
                        <div className="d-flex align-items-center justify-content-between gap-2">
                          <h3 className="unimart-chat-item-title mb-0" title={item.listing?.title}>
                            {item.listing?.title}
                          </h3>
                          {item.unreadCount > 0 && (
                            <span
                              className="badge rounded-pill bg-danger flex-shrink-0"
                              aria-label={`${item.unreadCount} unread`}
                              style={{ fontSize: '0.68rem' }}
                            >
                              {item.unreadCount}
                            </span>
                          )}
                        </div>

                        {/* Seller Name in Lighter Text + Archive toggle */}
                        <div className="unimart-chat-item-seller-line d-flex align-items-center justify-content-between gap-1">
                          <span className="text-truncate">👤 {item.participant?.name || item.participant?.displayName}</span>
                          <button
                            type="button"
                            className="unimart-chat-row-archive-btn"
                            title={item.archived ? 'Unarchive conversation' : 'Archive conversation'}
                            aria-label={item.archived ? 'Unarchive conversation' : 'Archive conversation'}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (item.archived) {
                                unarchiveConversation(item.id);
                              } else {
                                archiveConversation(item.id);
                              }
                            }}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>
                              {item.archived ? 'unarchive' : 'archive'}
                            </span>
                          </button>
                        </div>

                        <p className="unimart-chat-item-snippet">
                          {snippet}
                        </p>
                      </div>
                    </div>
                  );
                })
              )}
              {!IS_DEMO_MODE && !searchQuery.trim() && inboxPagination && (inboxPagination.page < inboxPagination.totalPages || conversations.length < inboxPagination.total) && (
                <div className="p-2 text-center border-top">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary rounded-pill w-100"
                    disabled={inboxPagination.loadingMore}
                    onClick={() => loadMoreConversations && loadMoreConversations()}
                  >
                    {inboxPagination.loadingMore ? 'Loading more...' : 'Load more conversations'}
                  </button>
                </div>
              )}
              {!IS_DEMO_MODE && searchQuery.trim() && inboxPagination && (inboxPagination.page < inboxPagination.totalPages || conversations.length < inboxPagination.total) && (
                <div className="px-3 py-2 text-muted text-center" style={{ fontSize: '0.72rem' }}>
                  Searching loaded conversations (page {inboxPagination.page} of {inboxPagination.totalPages}). Clear search to load older threads.
                </div>
              )}
            </div>
          </aside>

          {/* ----------------- RIGHT COLUMN: ACTIVE CONVERSATION ----------------- */}
          <main className="unimart-chat-main-panel">
            {conv ? (
              <>
                {/* Conversation Top Header: PRODUCT NAME ON MAIN, SELLER NAME ON LIGHT TEXT */}
                <div className="unimart-chat-panel-header">
                  <div className="unimart-chat-panel-header-left">
                    {/* Mobile Back to Conversations List */}
                    <button
                      type="button"
                      className="unimart-chat-back-arrow-btn d-md-none flex-shrink-0"
                      onClick={() => setMobileView('list')}
                      title="Back to conversations"
                      aria-label="Back to conversations"
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>
                        arrow_back
                      </span>
                    </button>
                    {/* Thumbnail Avatar with badge */}
                    <div className="unimart-chat-avatar-badge-wrap">
                      {conv.listing?.image ? (
                        <ListingImage
                          src={conv.listing.image}
                          alt={conv.listing?.title}
                          className="unimart-chat-header-avatar-img"
                          fallbackIcon="storefront"
                          iconSize={20}
                        />
                      ) : (
                        <div
                          className="unimart-chat-header-avatar-circle"
                          style={{ backgroundColor: conv.participant?.avatarBg || '#70182c' }}
                        >
                          {conv.participant?.avatar || 'S'}
                        </div>
                      )}
                      <span className="unimart-chat-header-badge-tag" title={`Seller: ${conv.participant?.name}`}>
                        {conv.participant?.badge || conv.participant?.name?.charAt(0) || 'S'}
                      </span>
                    </div>

                    {/* MAIN: Product Name (in bold) | SUB: Seller Name (in light text) */}
                    <div className="unimart-chat-header-title-box">
                      <div className="d-flex align-items-center gap-2 min-w-0">
                        {/* PRODUCT NAME ON MAIN (BOLD) */}
                        <h1 className="unimart-chat-header-title" title={displayListing?.title}>
                          {displayListing?.title}
                        </h1>
                        <button
                          type="button"
                          className="unimart-chat-chevron-btn"
                          onClick={toggleListingDetails}
                          title="View listing details"
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>
                            chevron_right
                          </span>
                        </button>
                      </div>

                      {/* SELLER NAME ON LIGHT TEXT */}
                      <div className="unimart-chat-header-subrow">
                        <span className="unimart-chat-seller-light-name" title={`Seller: ${conv.participant?.name}`}>
                          👤 {conv.participant?.name || conv.participant?.displayName || 'Campus Seller'}
                        </span>
                        <span className="unimart-chat-dot-sep">•</span>
                        <span>
                          {displayListing?.meetupSpot ? `${displayListing.meetupSpot} • ` : ''}
                          {isListingUnavailable
                            ? 'Unavailable / Removed'
                            : isListingSold
                            ? 'Sold'
                            : 'Available'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Right: Show / Hide listing button + Conversation menu */}
                  <div className="unimart-chat-panel-header-right d-flex align-items-center gap-2">
                    <button
                      type="button"
                      className="unimart-chat-show-reservation-btn"
                      onClick={toggleListingDetails}
                    >
                      {showListingDetails ? 'Hide listing' : 'Show listing'}
                    </button>
                    <div className="unimart-chat-header-menu-wrap" ref={headerMenuRef}>
                      <button
                        type="button"
                        className="unimart-chat-circle-icon-btn"
                        aria-label="Conversation options"
                        aria-expanded={showHeaderMenu}
                        title="Conversation options"
                        onClick={() => setShowHeaderMenu((prev) => !prev)}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                          more_vert
                        </span>
                      </button>
                      {showHeaderMenu && (
                        <div className="unimart-chat-header-dropdown" role="menu">
                          <button
                            type="button"
                            role="menuitem"
                            className="unimart-chat-menu-item"
                            onClick={() => {
                              setShowHeaderMenu(false);
                              if (conv.archived) {
                                unarchiveConversation(conv.id);
                              } else {
                                archiveConversation(conv.id);
                              }
                            }}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>
                              {conv.archived ? 'unarchive' : 'archive'}
                            </span>
                            <span>{conv.archived ? 'Unarchive chat' : 'Archive chat'}</span>
                          </button>
                          {conv.participant?.id && String(conv.participant.id) !== String(user?.id) && (
                            <button
                              type="button"
                              role="menuitem"
                              className="unimart-chat-menu-item is-danger"
                              onClick={() => {
                                setShowHeaderMenu(false);
                                setReportSellerTarget({
                                  sellerId: conv.participant.id,
                                  sellerName: conv.participant?.name || conv.participant?.displayName || 'Campus Member',
                                  conversationId: conv.id
                                });
                              }}
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>
                                flag
                              </span>
                              <span>Report {conv.myRole === 'seller' ? 'buyer' : 'seller'}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            className="unimart-chat-menu-item is-danger"
                            onClick={() => {
                              setShowHeaderMenu(false);
                              setConfirmModal({ type: 'clear-chat', convId: conv.id });
                            }}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>
                              delete_sweep
                            </span>
                            <span>Clear chat</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Message Stream */}
                <div className="unimart-chat-stream" ref={streamRef} onScroll={handleStreamScroll}>
                  {!IS_DEMO_MODE && conv.hasMoreHistory && (
                    <div className="text-center mb-2">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                        disabled={conv.loadingOlderHistory}
                        onClick={handleLoadOlder}
                        style={{ fontSize: '0.75rem' }}
                      >
                        {conv.loadingOlderHistory ? 'Loading earlier messages...' : 'Load earlier messages'}
                      </button>
                    </div>
                  )}

                  {!IS_DEMO_MODE && conv.loadingInitialHistory && (!conv.messages || conv.messages.length === 0) ? (
                    <div className="unimart-chat-skeleton-bubbles" role="status" aria-busy="true" aria-label="Loading conversation history">
                      <div className="unimart-chat-skeleton-bubble is-host" aria-hidden="true">
                        <div className="unimart-skeleton-block mb-2" style={{ height: '12px', width: '78%' }} />
                        <div className="unimart-skeleton-block" style={{ height: '12px', width: '52%' }} />
                      </div>
                      <div className="unimart-chat-skeleton-bubble is-mine" aria-hidden="true">
                        <div className="unimart-skeleton-block" style={{ height: '12px', width: '74%' }} />
                      </div>
                      <div className="unimart-chat-skeleton-bubble is-host" aria-hidden="true">
                        <div className="unimart-skeleton-block" style={{ height: '12px', width: '64%' }} />
                      </div>
                    </div>
                  ) : !IS_DEMO_MODE && conv.historyError && (!conv.messages || conv.messages.length === 0) ? (
                    <div className="unimart-chat-start-notice">
                      <p className="text-danger mb-2" style={{ fontSize: '0.82rem' }}>{conv.historyError}</p>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger rounded-pill"
                        onClick={() => openConversation(conv.id)}
                      >
                        Retry loading messages
                      </button>
                    </div>
                  ) : (!conv.messages || conv.messages.length === 0) ? (
                    <div className="unimart-chat-start-notice">
                      <span className="material-symbols-outlined mb-2" style={{ fontSize: '28px', color: '#70182c' }}>
                        {conv.clearedThroughSeq > 0 ? 'chat_bubble_outline' : 'waving_hand'}
                      </span>
                      <h4 className="fw-bold mb-1" style={{ fontSize: '0.96rem' }}>
                        {conv.clearedThroughSeq > 0
                          ? 'Chat cleared. Start a new conversation here.'
                          : `Start your conversation about ${displayListing?.title}`}
                      </h4>
                      <p className="text-muted mb-0" style={{ fontSize: '0.8rem', maxWidth: '400px' }}>
                        Chat directly with <strong>{conv.participant?.name}</strong>
                        {displayListing?.price !== null && displayListing?.price !== undefined
                          ? ` (₹${Number(displayListing.price).toLocaleString('en-IN')})`
                          : ''}. Type a message below to arrange a campus meetup or ask a question!
                      </p>
                    </div>
                  ) : (
                    conv.messages.map((msg, index) => {
                      const isUser = msg.isMine !== undefined ? Boolean(msg.isMine) : msg.sender === 'user';
                      const msgKey = msg.id || msg.clientMessageId || index;
                      const showDate =
                        index === 0 || conv.messages[index - 1]?.date !== msg.date;
                      const isPendingOrFailed = msg.deliveryStatus === 'pending' || msg.deliveryStatus === 'failed';
                      const isDeleted = Boolean(msg.deletedForEveryone);
                      const canReact = !isPendingOrFailed && !isDeleted && canSendInConv;
                      const replyTargetMsg = msg.replyTo?.messageId
                        ? conv.messages?.find((m) => String(m.id) === String(msg.replyTo.messageId))
                        : null;
                      const replyTargetLoaded = Boolean(replyTargetMsg);
                      const isReplyTargetDeleted = Boolean(
                        msg.replyTo?.status === 'deleted' ||
                        msg.replyTo?.deletedForEveryone ||
                        replyTargetMsg?.deletedForEveryone
                      );
                      const isReplyTargetUnavailable = Boolean(
                        !isReplyTargetDeleted &&
                        (msg.replyTo?.status === 'unavailable' || msg.replyTo?.unavailable)
                      );
                      const replyQuoteText =
                        msg.replyTo?.preview ||
                        msg.replyTo?.body ||
                        replyTargetMsg?.text ||
                        replyTargetMsg?.body ||
                        '';

                      return (
                        <React.Fragment key={msgKey}>
                          {/* Centered Date Divider */}
                          {showDate && msg.date && (
                            <div className="unimart-chat-airbnb-date-divider">
                              <span>{msg.date}</span>
                            </div>
                          )}

                          {/* Message Item */}
                          <div
                            ref={(el) => {
                              if (el) msgNodeRefs.current.set(String(msgKey), el);
                              else msgNodeRefs.current.delete(String(msgKey));
                            }}
                            className={`unimart-chat-airbnb-msg-wrap ${isUser ? 'user-side' : 'host-side'} ${highlightedMsgId === String(msg.id) ? 'unimart-chat-msg-highlight' : ''}`}
                          >
                            {/* Sender & timestamp header above bubble */}
                            <div className="unimart-chat-airbnb-msg-header">
                              {isUser ? `You · ${msg.timestamp}` : `${msg.senderName || conv.participant?.name} · ${msg.timestamp}`}
                            </div>

                            <div className="unimart-chat-bubble-row">
                              {!isPendingOrFailed && (
                                <button
                                  type="button"
                                  className="unimart-chat-msg-action-trigger"
                                  aria-label="Message actions"
                                  title="Message actions"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedReactionMessageId(null);
                                    setActionMenuMsg({ msg });
                                  }}
                                >
                                  <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>
                                    more_horiz
                                  </span>
                                </button>
                              )}

                              {/* Speech Bubble */}
                              <div
                                className={`unimart-chat-airbnb-bubble ${isUser ? 'bubble-user' : 'bubble-host'} ${isDeleted ? 'is-deleted' : ''}`}
                                onClick={() => {
                                  if (longPressFiredRef.current) {
                                    longPressFiredRef.current = false;
                                    return;
                                  }
                                  if (!canReact) return;
                                  setSelectedReactionMessageId(selectedReactionMessageId === msg.id ? null : msg.id);
                                }}
                                onContextMenu={(e) => {
                                  if (isPendingOrFailed) return;
                                  e.preventDefault();
                                  setSelectedReactionMessageId(null);
                                  setActionMenuMsg({ msg });
                                }}
                                onTouchStart={(e) => handleBubbleTouchStart(e, msg, isPendingOrFailed)}
                                onTouchMove={handleBubbleTouchMove}
                                onTouchEnd={clearLongPressTimer}
                                onTouchCancel={clearLongPressTimer}
                                title={canReact ? 'Click to react · Right-click for actions' : undefined}
                              >
                                {isDeleted ? (
                                  <div className="unimart-chat-deleted-placeholder">
                                    <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>block</span>
                                    <span>This message was deleted.</span>
                                  </div>
                                ) : (
                                  <>
                                    {msg.replyTo && (
                                      <div
                                        className={`unimart-chat-reply-quote ${replyTargetLoaded ? 'is-clickable' : ''}`}
                                        role={replyTargetLoaded ? 'button' : undefined}
                                        tabIndex={replyTargetLoaded ? 0 : undefined}
                                        onClick={(e) => {
                                          if (!replyTargetLoaded) return;
                                          e.stopPropagation();
                                          handleJumpToMessage(msg.replyTo.messageId);
                                        }}
                                        onKeyDown={(e) => {
                                          if (!replyTargetLoaded) return;
                                          if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            handleJumpToMessage(msg.replyTo.messageId);
                                          }
                                        }}
                                      >
                                        <div className="unimart-chat-reply-quote-author">
                                          {msg.replyTo.senderName || 'Student'}
                                        </div>
                                        <div className="unimart-chat-reply-quote-text">
                                          {isReplyTargetDeleted
                                            ? 'Original message deleted.'
                                            : isReplyTargetUnavailable
                                              ? 'Original message unavailable.'
                                              : replyQuoteText}
                                        </div>
                                      </div>
                                    )}

                                    <div className="unimart-chat-bubble-text">{msg.text ?? msg.body}</div>

                                    {msg.isEdited && (
                                      <div className="unimart-chat-edited-badge">Edited</div>
                                    )}

                                    {/* Floating Reaction Badges at bottom right of bubble */}
                                    {msg.reactions && msg.reactions.length > 0 && (
                                      <div className="unimart-chat-reaction-badge-pill">
                                        {msg.reactions.map((emoji) => {
                                          const count = msg.reactionCounts?.[emoji] || 1;
                                          const reactedByMe = Array.isArray(msg.myReactions)
                                            ? msg.myReactions.includes(emoji)
                                            : IS_DEMO_MODE;
                                          const badgeText = `${emoji}${count > 1 ? ` ${count}` : ''}`;
                                          if (canReact && reactedByMe) {
                                            return (
                                              <button
                                                key={emoji}
                                                type="button"
                                                className="reaction-emoji reaction-emoji-mine"
                                                aria-label={`${badgeText} — remove your reaction`}
                                                title="Click to remove your reaction"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  toggleReaction(msg.id, emoji);
                                                  setSelectedReactionMessageId(null);
                                                }}
                                              >
                                                {badgeText}
                                              </button>
                                            );
                                          }
                                          return (
                                            <span
                                              key={emoji}
                                              className={`reaction-emoji ${reactedByMe ? 'reaction-emoji-mine' : ''}`}
                                              aria-label={badgeText}
                                            >
                                              {badgeText}
                                            </span>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>

                            {/* Quick reaction picker toggle */}
                            {canReact && selectedReactionMessageId === msg.id && (
                              <div className="unimart-chat-reaction-picker" role="group" aria-label="Message reactions">
                                {SUPPORTED_CHAT_REACTIONS.map((emoji) => {
                                  const activeReact = Array.isArray(msg.myReactions)
                                    ? msg.myReactions.includes(emoji)
                                    : Boolean(IS_DEMO_MODE && msg.reactions?.includes(emoji));
                                  return (
                                    <button
                                      key={emoji}
                                      type="button"
                                      className={`reaction-pick-btn ${activeReact ? 'active' : ''}`}
                                      aria-label={`${activeReact ? 'Remove' : 'Add'} reaction ${emoji}`}
                                      aria-pressed={activeReact}
                                      onClick={() => {
                                        toggleReaction(msg.id, emoji);
                                        setSelectedReactionMessageId(null);
                                      }}
                                    >
                                      {emoji}
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {/* Honest Read Receipt or Pending / Failed Delivery State */}
                            {msg.deliveryStatus === 'pending' ? (
                              <div className="unimart-chat-read-receipt-line text-muted">
                                Sending...
                              </div>
                            ) : msg.deliveryStatus === 'failed' ? (
                              <div className="unimart-chat-read-receipt-line text-danger d-flex align-items-center justify-content-end gap-2 flex-wrap">
                                <span>{msg.error || 'Failed to send'}</span>
                                {!msg.idempotencyConflict && retryMessage && (
                                  <button
                                    type="button"
                                    className="btn btn-link btn-sm p-0 text-danger fw-semibold text-decoration-underline"
                                    onClick={() => retryMessage(msg.clientMessageId, conv.id)}
                                  >
                                    Retry
                                  </button>
                                )}
                                {dismissFailedMessage && (
                                  <button
                                    type="button"
                                    className="btn btn-link btn-sm p-0 text-muted text-decoration-none"
                                    onClick={() => dismissFailedMessage(msg.clientMessageId, conv.id)}
                                  >
                                    Dismiss
                                  </button>
                                )}
                              </div>
                            ) : msg.readReceipt ? (
                              <div className="unimart-chat-read-receipt-line">
                                {msg.readReceipt}
                              </div>
                            ) : null}
                          </div>
                        </React.Fragment>
                      );
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                {/* Response / Meetup Notice & Connection Banner */}
                <div className="unimart-chat-response-notice-wrap d-flex align-items-center justify-content-between gap-2 flex-wrap">
                  {copyNotice && (
                    <div className="unimart-chat-copy-toast" role="status">
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>check</span>
                      <span>{copyNotice}</span>
                    </div>
                  )}
                  {!IS_DEMO_MODE && (chatStatus?.offline || chatStatus?.sessionExpired || chatStatus?.actionError) ? (
                    <div className="unimart-chat-response-notice-pill text-danger" role="status">
                      <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>
                        {chatStatus?.offline ? 'wifi_off' : 'error_outline'}
                      </span>
                      <span>
                        {chatStatus?.sessionExpired
                          ? 'Session expired. Sign in again to continue.'
                          : chatStatus?.actionError || chatStatus?.lastError || 'Connection temporarily interrupted.'}
                      </span>
                      {chatStatus?.actionError && clearChatActionError && (
                        <button
                          type="button"
                          className="btn btn-link btn-sm p-0 ms-1 text-muted text-decoration-none"
                          onClick={clearChatActionError}
                          aria-label="Dismiss chat error"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="unimart-chat-response-notice-pill">
                      <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>
                        handshake
                      </span>
                      <span>
                        {conv.participant?.responseTime
                          ? `Typical response time: ${conv.participant.responseTime}`
                          : IS_DEMO_MODE
                            ? 'Student-to-student campus messaging (arranged via local browser demo)'
                            : 'Direct student-to-student campus messaging · Meet in public campus spots'}
                      </span>
                    </div>
                  )}
                </div>

                {/* Message Input Box (Airbnb Rounded Container - Clean & Glitch-Free) */}
                {!canSendInConv ? (
                  <div className="unimart-chat-airbnb-input-box bg-light text-muted text-center py-3 px-3">
                    <span className="small fw-semibold">
                      {sendDisabledReason || 'Messaging is disabled for this listing.'}
                    </span>
                  </div>
                ) : (
                  <form className="unimart-chat-airbnb-input-box" onSubmit={handleSend}>
                    {(editingMsg || replyToMsg) && (
                      <div className="unimart-chat-composer-banner">
                        <span className="material-symbols-outlined" style={{ fontSize: '17px', color: '#70182c' }}>
                          {editingMsg ? 'edit' : 'reply'}
                        </span>
                        <div className="unimart-chat-composer-banner-body">
                          <div className="unimart-chat-composer-banner-title">
                            {editingMsg ? 'Editing message' : `Replying to ${replyToMsg?.senderName || 'Student'}`}
                          </div>
                          <div className="unimart-chat-composer-banner-text">
                            {editingMsg ? editingMsg.body : replyToMsg?.body}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="unimart-chat-circle-icon-btn"
                          aria-label={editingMsg ? 'Cancel edit' : 'Cancel reply'}
                          title="Cancel"
                          onClick={() => {
                            if (editingMsg) setInputText('');
                            setEditingMsg(null);
                            setReplyToMsg(null);
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                        </button>
                      </div>
                    )}
                    <textarea
                      ref={composerInputRef}
                      className="unimart-chat-airbnb-textarea"
                      placeholder={editingMsg ? 'Edit your message...' : 'Write a message...'}
                      aria-label={editingMsg ? 'Edit message text' : 'Message text'}
                      rows={2}
                      maxLength={MAX_CHAT_MESSAGE_LENGTH}
                      value={inputText}
                      onChange={(e) => setInputText(e.target.value)}
                      onKeyDown={handleKeyDown}
                    />

                    <div className="unimart-chat-airbnb-input-toolbar">
                      <div className="unimart-chat-input-hint">
                        {editingMsg ? 'Press Enter to save · Esc to cancel' : 'Press Enter to send'} · {inputText.length}/{MAX_CHAT_MESSAGE_LENGTH}
                      </div>

                      <button
                        type="submit"
                        className="unimart-chat-airbnb-send-btn"
                        disabled={actionBusy || !inputText.trim() || inputText.length > MAX_CHAT_MESSAGE_LENGTH}
                        title={editingMsg ? 'Save message' : 'Send message'}
                        aria-label={editingMsg ? 'Save message' : 'Send message'}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                          {editingMsg ? 'check' : 'arrow_upward'}
                        </span>
                      </button>
                    </div>
                  </form>
                )}
              </>
            ) : (
              <div className="unimart-chat-no-conversation-panel">
                <div className="unimart-chat-no-conv-icon-box">
                  <span className="material-symbols-outlined" style={{ fontSize: '42px' }}>
                    mark_chat_unread
                  </span>
                </div>
                <h2 className="unimart-chat-no-conv-title">Your Campus Messages</h2>
                <p className="unimart-chat-no-conv-desc">
                  Connect directly with student peers on campus to inquire about textbooks, equipment, and handmade items.
                </p>
                <div className="unimart-chat-no-conv-tip">
                  <span className="material-symbols-outlined" style={{ fontSize: '17px', color: '#70182c' }}>
                    touch_app
                  </span>
                  <span>Select any product card on the marketplace and click <strong>"Chat"</strong> to begin!</span>
                </div>
              </div>
            )}
          </main>

          {/* ----------------- SIDE DRAWER: SHOW LISTING DETAILS (FULLSCREEN MODE ONLY) ----------------- */}
          {isFullScreen && showListingDetails && displayListing && (
            <aside className="unimart-chat-listing-drawer">
              <div className="unimart-chat-drawer-header">
                <h3 className="unimart-chat-drawer-title">Listing details</h3>
                <button
                  type="button"
                  className="unimart-chat-circle-icon-btn"
                  onClick={closeListingDetails}
                  title="Close details"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
                </button>
              </div>

              <div className="unimart-chat-drawer-body">
                <ListingImage
                  src={displayListing.image}
                  alt={displayListing.title}
                  className="unimart-chat-drawer-img"
                  fallbackIcon="storefront"
                  iconSize={32}
                />

                <div className="d-flex align-items-center justify-content-between gap-2 mt-3 mb-1">
                  <h4 className="fw-bold mb-0 text-truncate" style={{ fontSize: '1.05rem' }}>
                    {displayListing.title}
                  </h4>
                  {(isListingSold || isListingUnavailable) && (
                    <span className={`badge rounded-pill ${isListingUnavailable ? 'bg-secondary' : 'bg-danger'} flex-shrink-0`} style={{ fontSize: '0.7rem' }}>
                      {isListingUnavailable ? 'Unavailable' : 'Sold'}
                    </span>
                  )}
                </div>

                <div className="d-flex align-items-baseline gap-2 mb-3">
                  <span className="fw-bold" style={{ fontSize: '1.2rem', color: '#70182c' }}>
                    {displayListing.price !== null && displayListing.price !== undefined
                      ? `₹${Number(displayListing.price).toLocaleString('en-IN')}`
                      : 'Price unavailable'}
                  </span>
                  {displayListing.origPrice && Number(displayListing.origPrice) > Number(displayListing.price || 0) && (
                    <span className="text-muted text-decoration-line-through" style={{ fontSize: '0.85rem' }}>
                      ₹{Number(displayListing.origPrice).toLocaleString('en-IN')}
                    </span>
                  )}
                  {displayListing.condition && (
                    <span className="badge bg-light text-dark border ms-auto" style={{ fontSize: '0.72rem' }}>
                      {displayListing.condition}
                    </span>
                  )}
                </div>

                <div className="unimart-chat-drawer-info-block">
                  <span className="text-muted d-block mb-1" style={{ fontSize: '0.72rem', fontWeight: 600 }}>
                    CAMPUS MEETUP LOCATION
                  </span>
                  <div className="d-flex align-items-center gap-1.5 fw-semibold" style={{ fontSize: '0.85rem' }}>
                    <span className="material-symbols-outlined text-danger" style={{ fontSize: '17px' }}>
                      location_on
                    </span>
                    <span>{displayListing.meetupSpot || 'Library Entrance'}</span>
                  </div>
                </div>

                <div className="unimart-chat-drawer-info-block mt-3">
                  <span className="text-muted d-block mb-1" style={{ fontSize: '0.72rem', fontWeight: 600 }}>
                    SELLER INFORMATION
                  </span>
                  <div className="fw-semibold" style={{ fontSize: '0.86rem' }}>
                    {conv.participant?.name}
                  </div>
                  <div className="text-muted" style={{ fontSize: '0.74rem' }}>
                    {conv.participant?.department}
                  </div>
                </div>

                {isLiveAccessible ? (
                  <Link
                    to={`/listing/${displayListing.id}`}
                    className="btn btn-sm btn-outline-danger rounded-pill w-100 mt-3 fw-semibold"
                    onClick={closeChat}
                  >
                    View Listing Details
                  </Link>
                ) : isListingUnavailable ? (
                  <div className="alert alert-secondary py-2 px-3 small mt-3 mb-0 rounded-3">
                    This listing is no longer publicly available or was deleted.
                  </div>
                ) : null}
              </div>
            </aside>
          )}
        </div>
      </div>

      {/* ================= COMPANION FLOATING LISTING WINDOW (FLOATING MODE ONLY) ================= */}
      {!isFullScreen && showListingDetails && displayListing && (
        <aside
          className={`unimart-chat-companion-window ${isExitingListing ? 'companion-exit' : ''}`}
          onClick={(e) => e.stopPropagation()}
          aria-label="Listing details floating window"
        >
          <div className="unimart-chat-companion-header">
            <div className="d-flex align-items-center gap-2">
              <span className="material-symbols-outlined" style={{ fontSize: '20px', color: '#70182c' }}>
                storefront
              </span>
              <h3 className="unimart-chat-companion-title">Listing details</h3>
            </div>
            <button
              type="button"
              className="unimart-chat-circle-icon-btn"
              onClick={closeListingDetails}
              title="Close listing window"
              aria-label="Close listing window"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
            </button>
          </div>

          <div className="unimart-chat-companion-body">
            <div className="unimart-companion-img-wrap">
              <ListingImage
                src={displayListing.image}
                alt={displayListing.title}
                className="unimart-chat-drawer-img"
                fallbackIcon="storefront"
                iconSize={32}
              />
              {displayListing.condition && (
                <span className="unimart-companion-condition-tag">
                  {displayListing.condition}
                </span>
              )}
            </div>

            <div className="d-flex align-items-start justify-content-between gap-2 mt-3 mb-1">
              <h4 className="fw-bold mb-0" style={{ fontSize: '1.05rem', lineHeight: '1.35' }}>
                {displayListing.title}
              </h4>
              {(isListingSold || isListingUnavailable) && (
                <span className={`badge rounded-pill ${isListingUnavailable ? 'bg-secondary' : 'bg-danger'} flex-shrink-0`} style={{ fontSize: '0.7rem' }}>
                  {isListingUnavailable ? 'Unavailable' : 'Sold'}
                </span>
              )}
            </div>

            <div className="d-flex align-items-baseline gap-2 mb-3">
              <span className="fw-bold" style={{ fontSize: '1.25rem', color: '#70182c' }}>
                {displayListing.price !== null && displayListing.price !== undefined
                  ? `₹${Number(displayListing.price).toLocaleString('en-IN')}`
                  : 'Price unavailable'}
              </span>
              {displayListing.origPrice && Number(displayListing.origPrice) > Number(displayListing.price || 0) && (
                <span className="text-muted text-decoration-line-through" style={{ fontSize: '0.85rem' }}>
                  ₹{Number(displayListing.origPrice).toLocaleString('en-IN')}
                </span>
              )}
            </div>

            <div className="unimart-chat-drawer-info-block">
              <span className="text-muted d-block mb-1" style={{ fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.04em' }}>
                CAMPUS MEETUP LOCATION
              </span>
              <div className="d-flex align-items-center gap-1.5 fw-semibold" style={{ fontSize: '0.85rem' }}>
                <span className="material-symbols-outlined text-danger" style={{ fontSize: '18px' }}>
                  location_on
                </span>
                <span>{displayListing.meetupSpot || 'Library Entrance / Student Center'}</span>
              </div>
            </div>

            <div className="unimart-chat-drawer-info-block mt-3">
              <span className="text-muted d-block mb-1" style={{ fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.04em' }}>
                STUDENT SELLER
              </span>
              <div className="d-flex align-items-center gap-2">
                <div className="unimart-companion-avatar">
                  {conv.participant?.avatar ? (
                    <span style={{ fontSize: '1rem' }}>{conv.participant.avatar}</span>
                  ) : (
                    <span>{conv.participant?.name?.charAt(0) || 'S'}</span>
                  )}
                </div>
                <div>
                  <div className="fw-semibold" style={{ fontSize: '0.88rem' }}>
                    {conv.participant?.name || conv.participant?.displayName}
                  </div>
                  <div className="text-muted" style={{ fontSize: '0.74rem' }}>
                    {conv.participant?.department || 'Verified Student'}
                  </div>
                </div>
              </div>
            </div>

            {isLiveAccessible ? (
              <Link
                to={`/listing/${displayListing.id}`}
                className="btn btn-sm btn-outline-danger rounded-pill w-100 mt-3 fw-semibold"
                onClick={closeChat}
              >
                View Listing Details
              </Link>
            ) : isListingUnavailable ? (
              <div className="alert alert-secondary py-2 px-3 small mt-3 mb-0 rounded-3">
                This listing is no longer publicly available or was deleted.
              </div>
            ) : null}

            <div className="unimart-companion-safety-note mt-3">
              <span className="material-symbols-outlined" style={{ fontSize: '16px', color: '#16a34a' }}>
                verified_user
              </span>
              <span>Campus Safe Trade: Always meet in public campus spots and inspect the item before finalizing payment.</span>
            </div>
          </div>
        </aside>
      )}

      {actionMenuMsg?.msg && (() => {
        const targetMsg = actionMenuMsg.msg;
        const isMineMsg = targetMsg.isMine !== undefined ? Boolean(targetMsg.isMine) : targetMsg.sender === 'user';
        const isDeletedMsg = Boolean(targetMsg.deletedForEveryone);
        return (
          <div
            className="unimart-chat-action-overlay is-sheet-mode"
            role="presentation"
            onClick={() => setActionMenuMsg(null)}
          >
            <div
              className="unimart-chat-action-sheet"
              role="menu"
              aria-label="Message actions"
              onClick={(e) => e.stopPropagation()}
            >
              {!isDeletedMsg && canSendInConv && (
                <button
                  type="button"
                  role="menuitem"
                  className="unimart-chat-menu-item"
                  onClick={() => handleStartReply(targetMsg)}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>reply</span>
                  <span>Reply</span>
                </button>
              )}
              {!isDeletedMsg && (
                <button
                  type="button"
                  role="menuitem"
                  className="unimart-chat-menu-item"
                  onClick={() => {
                    handleCopyMessage(targetMsg);
                    setActionMenuMsg(null);
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>content_copy</span>
                  <span>Copy</span>
                </button>
              )}
              {isMineMsg && !isDeletedMsg && canSendInConv && (
                <button
                  type="button"
                  role="menuitem"
                  className="unimart-chat-menu-item"
                  onClick={() => handleStartEdit(targetMsg)}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>edit</span>
                  <span>Edit</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="unimart-chat-menu-item"
                onClick={async () => {
                  const targetId = targetMsg.id;
                  const targetConvId = conv?.id;
                  setActionMenuMsg(null);
                  if (targetConvId && targetId) {
                    await deleteMessageForMe(targetConvId, targetId);
                  }
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>visibility_off</span>
                <span>Delete for me</span>
              </button>
              {isMineMsg && !isDeletedMsg && (
                <button
                  type="button"
                  role="menuitem"
                  className="unimart-chat-menu-item is-danger"
                  onClick={() => {
                    const targetId = targetMsg.id;
                    const targetConvId = conv?.id;
                    setActionMenuMsg(null);
                    if (targetConvId && targetId) {
                      setConfirmModal({ type: 'delete-everyone', convId: targetConvId, msgId: targetId });
                    }
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>delete_forever</span>
                  <span>Delete for everyone</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="unimart-chat-menu-item border-top mt-1 pt-2"
                onClick={() => setActionMenuMsg(null)}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
                <span>Cancel</span>
              </button>
            </div>
          </div>
        );
      })()}

      {confirmModal && (
        <div
          className="unimart-chat-action-overlay"
          role="presentation"
          onClick={() => { if (!actionBusy) setConfirmModal(null); }}
        >
          <div
            className="unimart-chat-confirm-card"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="unimart-chat-confirm-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="unimart-chat-confirm-title" className="fw-bold mb-2" style={{ fontSize: '1rem' }}>
              {confirmModal.type === 'delete-everyone'
                ? 'Delete this message for everyone?'
                : 'Clear this chat?'}
            </h3>
            <p className="text-muted mb-3" style={{ fontSize: '0.84rem' }}>
              {confirmModal.type === 'delete-everyone'
                ? 'This message will be removed from both participants\' normal chat views.'
                : 'This clears message history only for you. The conversation remains available for new messages.'}
            </p>
            <div className="d-flex justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                disabled={actionBusy}
                onClick={() => setConfirmModal(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger rounded-pill px-3"
                disabled={actionBusy}
                onClick={handleConfirmAction}
              >
                {actionBusy
                  ? 'Working...'
                  : confirmModal.type === 'delete-everyone'
                    ? 'Delete for everyone'
                    : 'Clear chat'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ReportModal
        isOpen={Boolean(reportSellerTarget)}
        onClose={() => setReportSellerTarget(null)}
        type="seller"
        targetSellerId={reportSellerTarget?.sellerId}
        targetSellerName={reportSellerTarget?.sellerName}
        conversationId={reportSellerTarget?.conversationId}
        user={user}
      />
    </div>
  </div>
);
}
