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
import ListingImage from '../ListingImage.jsx';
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
    chatStatus,
    closeChat,
    openConversation,
    sendMessage,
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
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [showListingDetails, setShowListingDetails] = useState(false);
  const [isExitingListing, setIsExitingListing] = useState(false);
  const [selectedReactionMessageId, setSelectedReactionMessageId] = useState(null);
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [mobileView, setMobileView] = useState(() => (activeConversation ? 'chat' : 'list'));
  const [prevConvId, setPrevConvId] = useState(() => activeConversation?.id || null);

  const messagesEndRef = useRef(null);
  const streamRef = useRef(null);
  const exitDetailsTimerRef = useRef(null);
  const chatWindowRef = useRef(null);
  const lastNewestMessageKeyRef = useRef(null);
  const prevStreamConvIdRef = useRef(null);
  const isNearBottomLocalRef = useRef(true);

  useFocusTrap(Boolean(isOpen && !isMinimized), chatWindowRef);

  // Sync mobile view during render when activeConversation changes
  const currentConvId = activeConversation?.id || null;
  if (currentConvId !== prevConvId) {
    setPrevConvId(currentConvId);
    setMobileView(currentConvId ? 'chat' : 'list');
  }

  useEffect(() => {
    return () => {
      if (exitDetailsTimerRef.current) clearTimeout(exitDetailsTimerRef.current);
    };
  }, []);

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
        if (showListingDetails) {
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
  }, [isOpen, isMinimized, showListingDetails, closeChat]);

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

  const handleSend = (e) => {
    e?.preventDefault();
    if (!canSendInConv) return;
    const trimmed = inputText.trim();
    if (!trimmed || inputText.length > MAX_CHAT_MESSAGE_LENGTH) return;
    sendMessage(IS_DEMO_MODE ? trimmed : inputText);
    setInputText('');
    setSelectedReactionMessageId(null);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // Filter loaded conversations
  const filteredConversations = conversations.filter((c) => {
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
                <h2 className="unimart-chat-sidebar-title">Past conversations</h2>
              </div>

              {conversations.length > 0 && (
                <button
                  type="button"
                  className="unimart-chat-circle-icon-btn"
                  onClick={() => setShowSearch((prev) => !prev)}
                  title="Search conversations"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>
                    search
                  </span>
                </button>
              )}
            </div>

            {/* Search bar toggle */}
            {showSearch && (
              <div className="unimart-chat-search-container">
                <span className="material-symbols-outlined unimart-chat-search-magnifier">search</span>
                <input
                  type="text"
                  className="unimart-chat-search-field"
                  placeholder="Search conversations..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="unimart-chat-clear-search"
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
                    {user ? 'No conversations yet' : 'Sign in to chat'}
                  </h3>
                  <p className="unimart-chat-empty-text">
                    {user ? (
                      <>
                        Browse items on the campus marketplace and click <strong>"Chat"</strong> on any card to contact a seller.
                      </>
                    ) : (
                      'Please sign in with your Chitkara account to start a conversation with campus sellers.'
                    )}
                  </p>
                  {user ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-dark rounded-pill mt-2"
                      onClick={closeChat}
                    >
                      Browse Campus Marketplace
                    </button>
                  ) : (
                    <Link
                      to="/login"
                      className="btn btn-sm btn-danger rounded-pill mt-2 px-3"
                      onClick={closeChat}
                    >
                      Go to Sign In
                    </Link>
                  )}
                </div>
              ) : (
                filteredConversations.map((item) => {
                  const isActive = conv && conv.id === item.id;
                  const lastMsg = item.messages?.[item.messages.length - 1];

                  const reactedMsg = item.messages?.find((m) => m.reactions && m.reactions.length > 0);
                  const fallbackPreview =
                    item.lastMessage?.preview ||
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

                        {/* Seller Name in Lighter Text */}
                        <div className="unimart-chat-item-seller-line">
                          <span>👤 {item.participant?.name || item.participant?.displayName}</span>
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

                  {/* Right: Show / Hide listing button (No clipping!) */}
                  <div className="unimart-chat-panel-header-right">
                    <button
                      type="button"
                      className="unimart-chat-show-reservation-btn"
                      onClick={toggleListingDetails}
                    >
                      {showListingDetails ? 'Hide listing' : 'Show listing'}
                    </button>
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
                        waving_hand
                      </span>
                      <h4 className="fw-bold mb-1" style={{ fontSize: '0.96rem' }}>
                        Start your conversation about {displayListing?.title}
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
                      const canReact = !isPendingOrFailed && canSendInConv;

                      return (
                        <React.Fragment key={msgKey}>
                          {/* Centered Date Divider */}
                          {showDate && msg.date && (
                            <div className="unimart-chat-airbnb-date-divider">
                              <span>{msg.date}</span>
                            </div>
                          )}

                          {/* Message Item */}
                          <div className={`unimart-chat-airbnb-msg-wrap ${isUser ? 'user-side' : 'host-side'}`}>
                            {/* Sender & timestamp header above bubble */}
                            <div className="unimart-chat-airbnb-msg-header">
                              {isUser ? `You · ${msg.timestamp}` : `${msg.senderName || conv.participant?.name} · ${msg.timestamp}`}
                            </div>

                            {/* Speech Bubble */}
                            <div
                              className={`unimart-chat-airbnb-bubble ${isUser ? 'bubble-user' : 'bubble-host'}`}
                              onClick={() => {
                                if (!canReact) return;
                                setSelectedReactionMessageId(selectedReactionMessageId === msg.id ? null : msg.id);
                              }}
                              title={canReact ? 'Click to add a reaction' : undefined}
                            >
                              <div className="unimart-chat-bubble-text">{msg.text ?? msg.body}</div>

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
                <div className="unimart-chat-response-notice-wrap">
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
                    <textarea
                      className="unimart-chat-airbnb-textarea"
                      placeholder="Write a message..."
                      aria-label="Message text"
                      rows={2}
                      maxLength={MAX_CHAT_MESSAGE_LENGTH}
                      value={inputText}
                      onChange={(e) => setInputText(e.target.value)}
                      onKeyDown={handleKeyDown}
                    />

                    <div className="unimart-chat-airbnb-input-toolbar">
                      <div className="unimart-chat-input-hint">
                        Press <kbd>Enter</kbd> to send · {inputText.length}/{MAX_CHAT_MESSAGE_LENGTH}
                      </div>

                      <button
                        type="submit"
                        className="unimart-chat-airbnb-send-btn"
                        disabled={!inputText.trim() || inputText.length > MAX_CHAT_MESSAGE_LENGTH}
                        title="Send message"
                        aria-label="Send message"
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                          arrow_upward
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
    </div>
  </div>
);
}
