import React, { useState, useRef, useEffect, memo } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { useSelector } from 'react-redux';
import { isAdmin as checkIsAdmin } from '../lib/permissions.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { selectWishlistCount } from '../store/selectors.js';
import { useAuth } from '../context/authContextState.js';
import { useChatSummary } from '../context/chatContextState.js';
import { useCart } from '../context/cartContextState.js';
import { formatNotificationTime } from '../lib/accountStorage.js';
import { formatListingPrice } from '../lib/constants.js';
import { formatCount } from '../lib/formatters.js';
import { useSearchAutocomplete } from '../hooks/useSearchAutocomplete.js';
import SearchSuggestions from './SearchSuggestions.jsx';
import ListingImage from './ListingImage.jsx';
import MeetupReviewModal from './MeetupReviewModal.jsx';
import FeedbackModal from './FeedbackModal.jsx';

const Navbar = memo(function Navbar({
  handleGoToLogin,
  searchQuery,
  setSearchQuery,
  categories = [],
  selectedCategory = 'All',
  setSelectedCategory,
  visibleListings = [],
  onNavigateToListing,
  hideMobileBottomNav = false,
  mobileNavActiveTab = 'explore',
  handleSellClick,
  onSearchSubmit,
  onSavedClick,
  catalogTab = 'all',
  setCatalogTab,
  theme,
  toggleTheme,
  user,
  logout,
  closeChat,
  navigate
}) {
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [pendingAdminNotif, setPendingAdminNotif] = useState(null);
  const [isFeedbackOpen, setIsFeedbackOpen] = useState(false);
  const [mobileActiveTab, setMobileActiveTab] = useState(mobileNavActiveTab);
  const [prevNavTab, setPrevNavTab] = useState(mobileNavActiveTab);
  const [prevUserId, setPrevUserId] = useState(() => user?.id || null);

  // Sync active tab when navigated from another route (e.g. /saved)
  if (mobileNavActiveTab && mobileNavActiveTab !== prevNavTab) {
    setPrevNavTab(mobileNavActiveTab);
    setMobileActiveTab(mobileNavActiveTab);
  }

  // Close account popovers when switching users or signing out 
  const currentUserId = user?.id || null;
  if (currentUserId !== prevUserId) {
    setPrevUserId(currentUserId);
    if (isUserMenuOpen) setIsUserMenuOpen(false);
    if (isNotificationsOpen) setIsNotificationsOpen(false);
    if (isCartOpen) setIsCartOpen(false);
  }

  const savedCount = useSelector(selectWishlistCount);
  const {
    canDualMode = false,
    workspaceMode = 'student',
    setWorkspaceMode
  } = useAuth() || {};
  const roleBadgeLabel = !user
    ? 'Guest'
    : checkIsAdmin(user)
      ? canDualMode
        ? workspaceMode === 'admin'
          ? 'Admin Mode'
          : 'Student Mode'
        : 'Admin'
      : 'Student';
  const {
    isOpen: isChatOpen,
    unreadTotal = 0,
    toggleChat,
    openChatWithItem
  } = useChatSummary() || {};

  const {
    cartItems = [],
    eligibleCartItems = [],
    cartSubtotal = 0,
    notifications = [],
    handleRemoveFromCart,
    isMeetupReviewOpen = false,
    openMeetupReview,
    closeMeetupReview,
    handleMarkAllNotificationsRead,
    handleMarkNotificationRead,
    handleClearNotifications
  } = useCart() || {};

  const {
    containerRef: searchBoxRef,
    isOpen: isSuggestionsOpen,
    setIsOpen: setSuggestionsOpen,
    activeIndex: suggestionActiveIdx,
    suggestions,
    handleInputChange,
    handleInputKeyDown,
    handleSubmit: handleDesktopSearchSubmit,
    triggerSelectProduct,
    triggerSelectCategory,
    triggerSelectRecent,
    handleClearRecent
  } = useSearchAutocomplete({
    searchQuery,
    setSearchQuery,
    visibleListings,
    onSelectCategory: setSelectedCategory,
    onSelectProduct: (item) => {
      if (onNavigateToListing) {
        onNavigateToListing(item);
      } else if (navigate) {
        navigate(`/listing/${item.id}`);
      }
    },
    onSearchSubmit
  });

  const navActionsRef = useRef(null);
  const mobileProfileSheetRef = useRef(null);

  // Close all open popovers when clicking outside or pressing Escape
  useEffect(() => {
    function handleClickOutside(event) {
      const inNav = navActionsRef.current && navActionsRef.current.contains(event.target);
      const inMobileSheet = mobileProfileSheetRef.current && mobileProfileSheetRef.current.contains(event.target);
      if (!inNav && !inMobileSheet) {
        setIsUserMenuOpen(false);
        setIsNotificationsOpen(false);
        setIsCartOpen(false);
      }
    }

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setIsUserMenuOpen(false);
        setIsNotificationsOpen(false);
        setIsCartOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    const openFeedbackListener = () => setIsFeedbackOpen(true);
    window.addEventListener('unimart:open-feedback', openFeedbackListener);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('unimart:open-feedback', openFeedbackListener);
    };
  }, []);

  const toggleNotifications = () => {
    setIsNotificationsOpen((prev) => !prev);
    setIsCartOpen(false);
    setIsUserMenuOpen(false);
  };

  const toggleCart = () => {
    setIsCartOpen((prev) => !prev);
    setIsNotificationsOpen(false);
    setIsUserMenuOpen(false);
  };

  const toggleUserMenu = () => {
    if (!user) {
      handleGoToLogin();
    } else {
      setIsUserMenuOpen((prev) => !prev);
      setIsNotificationsOpen(false);
      setIsCartOpen(false);
    }
  };

  const unreadCount = notifications.filter((n) => !n.read).length;
  const totalCartCount = cartItems.length;

  const getNotifCategoryLabel = (notif) => {
    const cat = String(notif?.category || '');
    if (cat === 'admin_moderation') return 'Moderation';
    if (cat === 'admin_report') return 'Report';
    if (cat === 'admin_feedback') return 'Feedback';
    if (cat === 'price_drop') return 'Price Drop';
    return null;
  };

  const handleOpenNotification = (notif) => {
    if (!notif) return;
    if (handleMarkNotificationRead) handleMarkNotificationRead(notif.id);
    if (!notif.linkTo || !navigate) return;
    setIsNotificationsOpen(false);
    const needsAdminSwitch =
      (notif.workspaceModeRequired === 'admin' || String(notif.linkTo).startsWith('/admin')) &&
      canDualMode &&
      workspaceMode === 'student';
    if (needsAdminSwitch) {
      setPendingAdminNotif(notif);
      return;
    }
    navigate(notif.linkTo);
  };

  return (
    <>
      <a href="#main-content" className="unimart-skip-link">Skip to main content</a>
      <nav className="unimart-dash-nav">
        <div className="d-flex align-items-center justify-content-between gap-2 gap-lg-3" style={{ minWidth: 0 }}>
          {/* Brand Logo */}
          <div className="d-flex align-items-center gap-2 gap-xl-3 flex-shrink-0">
            <div
              className="unimart-logo-group"
              onClick={() => (navigate ? navigate('/') : window.location.assign('/'))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  if (navigate) navigate('/');
                }
              }}
              role="button"
              tabIndex={0}
              style={{ cursor: 'pointer' }}
              title="Go to UNIMART Marketplace Home"
              aria-label="Go to UNIMART Marketplace Home"
            >
              <div className="unimart-logo-badge">
                <span className="material-symbols-outlined">local_mall</span>
              </div>
              <span>UNIMART</span>
            </div>

            {!user && (
              <button
                type="button"
                className="btn btn-sm btn-light border rounded-pill d-none d-xl-inline-flex align-items-center gap-1 text-muted text-nowrap flex-shrink-0"
                onClick={handleGoToLogin}
                title="Sign in with Chitkara credentials"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>login</span>
                <span style={{ fontSize: '0.8rem' }}>Sign In</span>
              </button>
            )}
          </div>

          {/* Dynamic & Interactive Search Bar (Desktop) */}
          <div ref={searchBoxRef} className="unimart-search-shell d-none d-md-block position-relative flex-grow-1">
            <form
              className="unimart-search-bar"
              onSubmit={handleDesktopSearchSubmit}
              role="search"
            >
              <span
                className="material-symbols-outlined text-muted me-2"
                style={{ fontSize: '20px', cursor: onSearchSubmit ? 'pointer' : 'default' }}
                onClick={() => handleDesktopSearchSubmit()}
              >
                search
              </span>
              <input
                type="text"
                role="combobox"
                placeholder="Search books, crafts, lab gear..."
                className="unimart-search-input"
                value={searchQuery}
                onFocus={() => setSuggestionsOpen(true)}
                onChange={(e) => handleInputChange(e.target.value)}
                onKeyDown={handleInputKeyDown}
                aria-label="Search marketplace products"
                aria-autocomplete="list"
                aria-expanded={isSuggestionsOpen}
                aria-controls="desktop-search-suggestions"
                aria-activedescendant={
                  isSuggestionsOpen && suggestionActiveIdx >= 0
                    ? `desktop-search-suggestions-opt-${suggestionActiveIdx}`
                    : undefined
                }
              />

              {searchQuery && (
                <button
                  type="button"
                  className="unimart-search-clear-btn"
                  onClick={() => {
                    setSearchQuery('');
                    setSuggestionsOpen(false);
                    if (onSearchSubmit) onSearchSubmit('');
                  }}
                  title="Clear search text"
                  aria-label="Clear search text"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                </button>
              )}

              {/* Category Dropdown inside Search Bar */}
              <select
                className="unimart-search-cat-select"
                value={selectedCategory}
                onChange={(e) => {
                  if (setSelectedCategory) setSelectedCategory(e.target.value);
                }}
                title="Filter by category"
                aria-label="Filter by category"
              >
                <option value="All">All Categories</option>
                {categories.map((c) => (
                  <option key={c.id || c.key || c.name} value={c.id || c.key || c.name}>
                    {c.name}
                  </option>
                ))}
              </select>

              <button
                type="submit"
                className="unimart-search-btn"
                title="Search items"
                aria-label="Search items"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_forward</span>
              </button>
            </form>

            <SearchSuggestions
              listboxId="desktop-search-suggestions"
              isOpen={isSuggestionsOpen}
              query={searchQuery}
              suggestions={suggestions}
              activeIndex={suggestionActiveIdx}
              onSelectProduct={triggerSelectProduct}
              onSelectCategory={triggerSelectCategory}
              onSelectRecent={triggerSelectRecent}
              onClearRecent={handleClearRecent}
            />
          </div>

          {/* Right Actions: Sell Item, Theme, Notifications, Cart, Profile */}
          <div className="d-flex align-items-center gap-2 gap-lg-3 position-relative unimart-nav-actions flex-shrink-0" ref={navActionsRef}>
            {/* Sell Item Button (Tablet & Desktop; Mobile uses center bottom nav) */}
            <button
              type="button"
              className="unimart-sell-btn d-none d-md-inline-flex"
              onClick={handleSellClick}
              title="List an item for sale"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>add_circle</span>
              <span className="d-none d-lg-inline">Sell an Item</span>
              <span className="d-lg-none">Sell</span>
            </button>

            {/* Dark/Light Theme Toggle Button */}
            <button
              type="button"
              className="unimart-icon-action-btn unimart-theme-toggle-btn"
              onClick={toggleTheme}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              aria-label="Toggle dark/light theme"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>
                {theme === 'dark' ? 'light_mode' : 'dark_mode'}
              </span>
            </button>

            {/* Notification Bell with Campus Alerts Popover */}
            <div className="position-relative">
              <button
                type="button"
                className={`unimart-icon-action-btn ${isNotificationsOpen ? 'active' : ''}`}
                onClick={toggleNotifications}
                title="Campus alerts & notifications"
                aria-label={unreadCount > 0 ? `Campus alerts, ${formatCount(unreadCount, 'unread notification')}` : 'Campus alerts'}
                aria-expanded={isNotificationsOpen}
              >
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '21px' }}>notifications</span>
                {unreadCount > 0 && (
                  <span className="unimart-badge-count" aria-hidden="true">{unreadCount}</span>
                )}
              </button>

              {/* Notifications Popover Dropdown */}
              {isNotificationsOpen && (
                <div
                  className="unimart-popover-menu unimart-notifications-popover shadow-lg"
                  role="dialog"
                  aria-label="Campus Alerts"
                >
                  <div className="unimart-popover-header">
                    <div className="fw-bold fs-6">Campus Alerts</div>
                    <div className="d-flex align-items-center gap-2">
                      {unreadCount > 0 ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-link p-0 text-decoration-none small text-danger fw-semibold"
                          onClick={handleMarkAllNotificationsRead}
                        >
                          Mark all read
                        </button>
                      ) : notifications.length > 0 ? (
                        <span className="small text-muted">All read</span>
                      ) : null}
                      {handleClearNotifications && notifications.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm btn-link p-0 text-decoration-none small text-muted fw-semibold"
                          onClick={handleClearNotifications}
                          aria-label="Clear notification history"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  {unreadTotal > 0 && (
                    <button
                      type="button"
                      className="unimart-notif-chat-strip w-100 text-start border-bottom"
                      onClick={() => {
                        setIsNotificationsOpen(false);
                        if (toggleChat) toggleChat();
                      }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '17px', color: 'var(--unimart-maroon)' }}>
                        mark_chat_unread
                      </span>
                      <span className="small fw-semibold flex-grow-1">
                        {unreadTotal} unread chat {unreadTotal === 1 ? 'message' : 'messages'}
                      </span>
                      <span className="small text-danger fw-semibold">Open</span>
                    </button>
                  )}

                  <div className="unimart-notif-list">
                    {notifications && notifications.length > 0 ? (
                      notifications.map((notif) => {
                        const catLabel = getNotifCategoryLabel(notif);
                        return (
                          <div
                            key={notif.id}
                            className={`unimart-notif-item ${notif.read ? '' : 'unread'}`}
                            onClick={() => handleOpenNotification(notif)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                handleOpenNotification(notif);
                              }
                            }}
                          >
                            <div className="unimart-notif-icon-wrap">
                              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                                {notif.icon || 'notifications'}
                              </span>
                            </div>
                            <div className="flex-grow-1" style={{ minWidth: 0 }}>
                              <div className="d-flex justify-content-between align-items-center gap-1">
                                <span className="fw-bold small text-dark text-truncate">{notif.title}</span>
                                <span className="text-muted ms-1 flex-shrink-0" style={{ fontSize: '0.68rem' }}>
                                  {notif.time || formatNotificationTime(notif.createdAt)}
                                </span>
                              </div>
                              {catLabel && (
                                <div className="mt-1">
                                  <span className="badge rounded-pill bg-secondary-subtle text-secondary-emphasis" style={{ fontSize: '0.62rem' }}>
                                    {catLabel}
                                  </span>
                                </div>
                              )}
                              <p className="mb-0 text-muted small mt-1" style={{ fontSize: '0.78rem', lineHeight: '1.3' }}>
                                {notif.desc}
                              </p>
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div className="text-center py-4 px-3 text-muted small">
                        {user
                          ? 'No alerts yet. Activity from your listings and local reviews will appear here.'
                          : 'Sign in to view listing alerts and activity updates.'}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Cart Button with Interactive Meetup Cart Drawer */}
            <div className="position-relative">
              <button
                type="button"
                className={`unimart-icon-action-btn ${isCartOpen ? 'active' : ''}`}
                onClick={toggleCart}
                title="Your Campus Cart"
                aria-label={totalCartCount > 0 ? `Shopping Cart, ${totalCartCount} ${totalCartCount === 1 ? 'item' : 'items'}` : 'Shopping Cart'}
                aria-expanded={isCartOpen}
              >
                <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: '21px' }}>shopping_cart</span>
                {totalCartCount > 0 && (
                  <span className="unimart-badge-count" aria-hidden="true">{totalCartCount}</span>
                )}
              </button>

              {/* Cart Popover Drawer */}
              {isCartOpen && (
                <div
                  className="unimart-popover-menu unimart-cart-popover shadow-lg"
                  role="dialog"
                  aria-label="Campus Meetup Cart"
                >
                  <div className="d-flex justify-content-between align-items-center pb-2 border-bottom">
                    <div>
                      <span className="fw-bold fs-6">Campus Meetup Cart</span>
                      <span className="badge rounded-pill bg-light text-dark border ms-2 small">
                        {totalCartCount} item{totalCartCount === 1 ? '' : 's'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn-close"
                      style={{ fontSize: '0.75rem' }}
                      onClick={() => setIsCartOpen(false)}
                      aria-label="Close cart"
                    ></button>
                  </div>

                  {cartItems.length === 0 ? (
                    <div className="text-center py-4 text-muted">
                      <span className="material-symbols-outlined d-block mb-2" style={{ fontSize: '32px' }}>
                        remove_shopping_cart
                      </span>
                      <p className="small mb-2 px-2">
                        {!user
                          ? 'Sign in with your Chitkara account to add listings to your campus cart.'
                          : 'Your campus cart is currently empty.'}
                      </p>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger rounded-pill px-3"
                        onClick={() => {
                          setIsCartOpen(false);
                          if (!user) {
                            handleGoToLogin();
                          } else if (navigate) {
                            navigate('/');
                          } else if (onSearchSubmit) {
                            onSearchSubmit('');
                          }
                        }}
                      >
                        {!user ? 'Sign In' : 'Explore Marketplace'}
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="unimart-cart-list">
                        {cartItems.map((item) => (
                          <div key={item.id} className={`unimart-cart-row ${!item.isAvailable ? 'is-unavailable' : ''}`}>
                            <Link
                              to={`/listing/${item.id}`}
                              onClick={() => setIsCartOpen(false)}
                              className="flex-shrink-0 text-decoration-none"
                              aria-label={`View ${item.title}`}
                            >
                              <ListingImage
                                src={item.image}
                                alt={item.title}
                                className="unimart-cart-item-thumb"
                                fallbackIcon={item.icon || 'shopping_bag'}
                                iconSize={18}
                              />
                            </Link>
                            <div className="flex-grow-1" style={{ minWidth: 0 }}>
                              <Link
                                to={`/listing/${item.id}`}
                                onClick={() => setIsCartOpen(false)}
                                className="fw-semibold small text-truncate d-block text-decoration-none unimart-cart-title-link"
                                title={item.title}
                              >
                                {item.title}
                              </Link>
                              <div className="text-muted small text-truncate" style={{ fontSize: '0.72rem' }}>
                                <strong style={{ color: 'var(--unimart-maroon)' }}>
                                  {formatListingPrice(item.price)}
                                </strong>
                                {item.seller ? ` • ${item.seller}` : ''}
                              </div>
                              <div className="text-muted d-flex align-items-center gap-1 flex-wrap" style={{ fontSize: '0.68rem' }}>
                                {item.unavailableReason ? (
                                  <span className="badge bg-secondary-subtle text-secondary-emphasis rounded-pill px-2 py-0">
                                    {item.unavailableReason}
                                  </span>
                                ) : item.meetupSpot ? (
                                  <span className="text-truncate">{item.meetupSpot}</span>
                                ) : null}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-link text-danger p-1 flex-shrink-0"
                              onClick={() => handleRemoveFromCart && handleRemoveFromCart(item.id)}
                              title="Remove from cart"
                              aria-label={`Remove ${item.title} from cart`}
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>delete</span>
                            </button>
                          </div>
                        ))}
                      </div>

                      <div className="pt-2 border-top">
                        <div className="d-flex justify-content-between align-items-center mb-3">
                          <span className="text-muted small">
                            Estimated Total ({eligibleCartItems.length} available):
                          </span>
                          <span className="fw-bolder fs-5" style={{ color: 'var(--unimart-maroon)' }}>
                            ₹{cartSubtotal.toLocaleString('en-IN')}
                          </span>
                        </div>
                        <button
                          type="button"
                          id="cart-review-meetup-btn"
                          className="unimart-sell-btn w-100 justify-content-center py-2"
                          disabled={eligibleCartItems.length === 0}
                          onClick={() => {
                            setIsCartOpen(false);
                            if (openMeetupReview) openMeetupReview();
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>handshake</span>
                          <span>Review Meetup Plan</span>
                        </button>
                        <div className="text-center mt-2">
                          <span className="text-muted" style={{ fontSize: '0.68rem' }}>
                            Pay in-person via UPI or Cash during campus meetup
                          </span>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Consolidated Profile Chip with 3 Lines + Dropdown (Tablet & Desktop; Mobile uses bottom nav) */}
            <div className="position-relative d-none d-md-block">
              <div
                className={`unimart-user-chip ${!user ? 'cursor-pointer' : ''} ${isUserMenuOpen ? 'active' : ''}`}
                onClick={toggleUserMenu}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    toggleUserMenu();
                  }
                }}
                title={
                  !user
                    ? 'Guest Mode (Click to Sign In)'
                    : `${user.name} • ${user.student_id || user.studentId || (checkIsAdmin(user) ? 'ADMIN-001' : '')} • ${checkIsAdmin(user) ? 'Admin' : 'Student'}`
                }
                id="unimart-navbar-profile-chip"
              >
                {/* Avatar circle with initial */}
                <div className={`unimart-avatar ${checkIsAdmin(user) ? 'admin-avatar' : ''}`}>
                  {!user ? 'G' : (user.name ? user.name.charAt(0).toUpperCase() : 'U')}
                </div>

                {/* 3 Lines: Line 1 name (bold), Line 2 roll number (small, grey), Line 3 access level (small, maroon) */}
                <div className="unimart-chip-lines">
                  <span className="unimart-chip-name">
                    {!user ? 'Guest' : user.name}
                  </span>
                  <span className="unimart-chip-roll">
                    {!user ? 'Not signed in' : (user.student_id || user.studentId || (checkIsAdmin(user) ? 'ADMIN-001' : 'Student Account'))}
                  </span>
                  <span className="unimart-chip-role">
                    {roleBadgeLabel}
                  </span>
                </div>
              </div>

              {/* Profile Dropdown Menu for Logged In User */}
              {isUserMenuOpen && user && (
                <div className="unimart-profile-dropdown shadow-lg">
                  <div className="unimart-dropdown-user-header p-3 border-bottom">
                    <div className="d-flex align-items-center gap-2 mb-2">
                      <div className={`unimart-avatar ${checkIsAdmin(user) ? 'admin-avatar' : ''}`}>
                        {user.name ? user.name.charAt(0).toUpperCase() : 'U'}
                      </div>
                      <div className="d-flex flex-column text-start">
                        <span className="fw-bold" style={{ fontSize: '0.88rem', color: 'var(--unimart-text-dark)' }}>
                          {user.name}
                        </span>
                        <span className="text-muted" style={{ fontSize: '0.74rem' }}>
                          {user.student_id || user.studentId || (checkIsAdmin(user) ? 'ADMIN-001' : 'Student Account')}
                        </span>
                        <span className="fw-semibold" style={{ fontSize: '0.74rem', color: '#70182c' }}>
                          {roleBadgeLabel}
                        </span>
                      </div>
                    </div>
                    <div className="text-muted d-flex align-items-center gap-1 flex-wrap" style={{ fontSize: '0.72rem' }}>
                      <span>{user.email}</span>
                      {!IS_DEMO_MODE && user.email_verified && (
                        <span className="badge text-bg-success" style={{ fontSize: '0.62rem' }}>Verified</span>
                      )}
                    </div>
                  </div>

                  {/* Saved Listings link */}
                  <div className="py-1 border-bottom">
                    <button
                      type="button"
                      id="nav-dropdown-saved-btn"
                      className="dropdown-item d-flex align-items-center justify-content-between gap-2 px-3 py-2 fw-semibold"
                      style={{ fontSize: '0.8rem' }}
                      onClick={() => {
                        setIsUserMenuOpen(false);
                        if (navigate) navigate('/saved');
                      }}
                    >
                      <span className="d-inline-flex align-items-center gap-2">
                        <span className="material-symbols-outlined" style={{ fontSize: '16px', color: 'var(--unimart-maroon)' }}>
                          favorite
                        </span>
                        <span>Saved Items</span>
                      </span>
                      <span className="badge rounded-pill bg-light text-dark border">{savedCount}</span>
                    </button>
                  </div>

                  {/* Workspace Mode Switcher for authorized dual-mode admins, or direct Admin Dashboard link */}
                  {checkIsAdmin(user) && canDualMode ? (
                    <div className="unimart-mode-switch-card px-3 py-2 border-bottom">
                      <div className="unimart-mode-switch-title">Workspace Mode</div>
                      <div className="unimart-mode-switch-pills" role="group" aria-label="Switch workspace mode">
                        <button
                          type="button"
                          id="nav-mode-student-btn"
                          className={`unimart-mode-switch-pill ${workspaceMode === 'student' ? 'is-active' : ''}`}
                          aria-pressed={workspaceMode === 'student'}
                          onClick={() => {
                            setWorkspaceMode?.('student');
                            setIsUserMenuOpen(false);
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>storefront</span>
                          <span>Student Mode</span>
                        </button>
                        <button
                          type="button"
                          id="nav-mode-admin-btn"
                          className={`unimart-mode-switch-pill ${workspaceMode === 'admin' ? 'is-active' : ''}`}
                          aria-pressed={workspaceMode === 'admin'}
                          onClick={() => {
                            setWorkspaceMode?.('admin');
                            setIsUserMenuOpen(false);
                            navigate('/admin');
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>admin_panel_settings</span>
                          <span>Admin Mode</span>
                        </button>
                      </div>
                    </div>
                  ) : checkIsAdmin(user) ? (
                    <div className="py-1 border-bottom">
                      <button
                        type="button"
                        className="dropdown-item d-flex align-items-center gap-2 px-3 py-2 text-danger fw-semibold"
                        style={{ fontSize: '0.8rem' }}
                        onClick={() => {
                          setIsUserMenuOpen(false);
                          navigate('/admin');
                        }}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>admin_panel_settings</span>
                        <span>Admin Dashboard</span>
                      </button>
                    </div>
                  ) : null}

                  {/* Send Website Feedback */}
                  <div className="py-1 border-bottom">
                    <button
                      type="button"
                      id="nav-dropdown-feedback-btn"
                      className="dropdown-item d-flex align-items-center gap-2 px-3 py-2 fw-semibold"
                      style={{ fontSize: '0.8rem' }}
                      onClick={() => {
                        setIsUserMenuOpen(false);
                        setIsFeedbackOpen(true);
                      }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px', color: 'var(--unimart-maroon)' }}>
                        rate_review
                      </span>
                      <span>Send Feedback</span>
                    </button>
                  </div>

                  {/* Sign Out */}
                  <div className="p-2">
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-danger w-100 rounded-pill d-flex align-items-center justify-content-center gap-1 py-1"
                      style={{ fontSize: '0.78rem' }}
                      onClick={() => {
                        if (closeChat) closeChat();
                        logout();
                        setIsUserMenuOpen(false);
                      }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>logout</span>
                      <span>Sign Out</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </nav>

      {/* Mobile Profile Bottom Sheet (Logged-in users) */}
      {isUserMenuOpen && user && (
        <div
          className="unimart-mobile-sheet-backdrop d-md-none"
          onClick={() => setIsUserMenuOpen(false)}
          role="presentation"
        >
          <div
            ref={mobileProfileSheetRef}
            className="unimart-mobile-profile-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Account Menu"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="unimart-mobile-sheet-handle" aria-hidden="true" />
            <div className="d-flex align-items-center justify-content-between mb-3">
              <div className="d-flex align-items-center gap-3 min-w-0">
                <div className={`unimart-avatar ${checkIsAdmin(user) ? 'admin-avatar' : ''}`} style={{ width: '42px', height: '42px', fontSize: '1rem' }}>
                  {user.name ? user.name.charAt(0).toUpperCase() : 'U'}
                </div>
                <div className="min-w-0">
                  <div className="fw-bold text-truncate" style={{ fontSize: '0.96rem', color: 'var(--unimart-text-dark)' }}>
                    {user.name}
                  </div>
                  <div className="text-muted text-truncate" style={{ fontSize: '0.76rem' }}>
                    {user.student_id || user.studentId || (checkIsAdmin(user) ? 'ADMIN-001' : 'Student Account')} • {roleBadgeLabel}
                  </div>
                  <div className="text-muted text-truncate" style={{ fontSize: '0.72rem' }}>
                    {user.email}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="unimart-close-btn"
                onClick={() => setIsUserMenuOpen(false)}
                aria-label="Close account menu"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
              </button>
            </div>

            <div className="d-flex flex-column gap-2">
              {setCatalogTab && (
                <button
                  type="button"
                  className="btn btn-light border rounded-pill py-2 px-3 d-flex align-items-center justify-content-center gap-2 fw-semibold"
                  onClick={() => {
                    setCatalogTab(catalogTab === 'my' ? 'all' : 'my');
                    setIsUserMenuOpen(false);
                    document.getElementById('marketplace-catalog')?.scrollIntoView({ behavior: 'smooth' });
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>inventory_2</span>
                  <span>{catalogTab === 'my' ? 'View All Listings' : 'My Listings'}</span>
                </button>
              )}

              <button
                type="button"
                className="btn btn-light border rounded-pill py-2 px-3 d-flex align-items-center justify-content-center gap-2 fw-semibold"
                onClick={() => {
                  setIsUserMenuOpen(false);
                  if (navigate) navigate('/saved');
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--unimart-maroon)' }}>favorite</span>
                <span>Saved Items ({savedCount})</span>
              </button>

              {checkIsAdmin(user) && canDualMode ? (
                <div className="unimart-mode-switch-card unimart-mode-switch-mobile">
                  <div className="unimart-mode-switch-title">Workspace Mode</div>
                  <div className="unimart-mode-switch-pills" role="group" aria-label="Switch workspace mode">
                    <button
                      type="button"
                      id="mobile-mode-student-btn"
                      className={`unimart-mode-switch-pill ${workspaceMode === 'student' ? 'is-active' : ''}`}
                      aria-pressed={workspaceMode === 'student'}
                      onClick={() => {
                        setWorkspaceMode?.('student');
                        setIsUserMenuOpen(false);
                      }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>storefront</span>
                      <span>Student Mode</span>
                    </button>
                    <button
                      type="button"
                      id="mobile-mode-admin-btn"
                      className={`unimart-mode-switch-pill ${workspaceMode === 'admin' ? 'is-active' : ''}`}
                      aria-pressed={workspaceMode === 'admin'}
                      onClick={() => {
                        setWorkspaceMode?.('admin');
                        setIsUserMenuOpen(false);
                        navigate('/admin');
                      }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>admin_panel_settings</span>
                      <span>Admin Mode</span>
                    </button>
                  </div>
                </div>
              ) : checkIsAdmin(user) ? (
                <button
                  type="button"
                  className="btn btn-light border rounded-pill py-2 px-3 d-flex align-items-center justify-content-center gap-2 text-danger fw-semibold"
                  onClick={() => {
                    setIsUserMenuOpen(false);
                    navigate('/admin');
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>admin_panel_settings</span>
                  <span>Admin Dashboard</span>
                </button>
              ) : null}

              <button
                type="button"
                className="btn btn-light border rounded-pill py-2 px-3 d-flex align-items-center justify-content-center gap-2 fw-semibold"
                onClick={() => {
                  setIsUserMenuOpen(false);
                  setIsFeedbackOpen(true);
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--unimart-maroon)' }}>rate_review</span>
                <span>Send Feedback</span>
              </button>

              <button
                type="button"
                className="btn btn-outline-secondary rounded-pill py-2 px-3 d-flex align-items-center justify-content-center gap-2 fw-semibold"
                onClick={() => {
                  setIsUserMenuOpen(false);
                  handleGoToLogin();
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>home</span>
                <span>Landing Page</span>
              </button>

              <button
                type="button"
                className="btn btn-outline-danger rounded-pill py-2 px-3 d-flex align-items-center justify-content-center gap-2 fw-semibold"
                onClick={() => {
                  if (closeChat) closeChat();
                  logout();
                  setIsUserMenuOpen(false);
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>logout</span>
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile App-Like Bottom Navigation (< 768px) */}
      {!hideMobileBottomNav && (
        <nav className="unimart-mobile-bottom-nav d-md-none" aria-label="Mobile Navigation">
          <button
            type="button"
            className={`unimart-mobile-nav-item ${!isChatOpen && !isUserMenuOpen && mobileActiveTab === 'explore' ? 'active' : ''}`}
            onClick={() => {
              setMobileActiveTab('explore');
              setIsUserMenuOpen(false);
              setIsNotificationsOpen(false);
              setIsCartOpen(false);
              if (isChatOpen && closeChat) closeChat();
              if (setCatalogTab) setCatalogTab('all');
              const el = document.getElementById('marketplace-catalog');
              if (el) {
                el.scrollIntoView({ behavior: 'smooth' });
              } else if (navigate) {
                navigate('/');
              } else {
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
            aria-label="Explore Marketplace"
            aria-current={!isChatOpen && !isUserMenuOpen && mobileActiveTab === 'explore' ? 'page' : undefined}
          >
            <span className="material-symbols-outlined">explore</span>
            <span className="unimart-mobile-nav-label">Explore</span>
          </button>

          <button
            type="button"
            className={`unimart-mobile-nav-item ${!isChatOpen && !isUserMenuOpen && mobileActiveTab === 'saved' ? 'active' : ''}`}
            onClick={() => {
              setMobileActiveTab('saved');
              setIsUserMenuOpen(false);
              setIsNotificationsOpen(false);
              setIsCartOpen(false);
              if (onSavedClick) onSavedClick();
            }}
            aria-label={`Saved Items${savedCount > 0 ? `, ${formatCount(savedCount, 'saved item')}` : ''}`}
            aria-current={!isChatOpen && !isUserMenuOpen && mobileActiveTab === 'saved' ? 'page' : undefined}
          >
            <span className="unimart-mobile-nav-icon-wrap">
              <span className="material-symbols-outlined">favorite</span>
              {user && savedCount > 0 && (
                <span className="unimart-mobile-nav-badge">{savedCount > 9 ? '9+' : savedCount}</span>
              )}
            </span>
            <span className="unimart-mobile-nav-label">Saved</span>
          </button>

          <button
            type="button"
            className="unimart-mobile-nav-sell"
            onClick={() => {
              setIsUserMenuOpen(false);
              setIsNotificationsOpen(false);
              setIsCartOpen(false);
              if (handleSellClick) handleSellClick();
            }}
            aria-label="Sell an Item"
          >
            <span className="unimart-mobile-sell-circle">
              <span className="material-symbols-outlined">add</span>
            </span>
            <span className="unimart-mobile-nav-label">Sell</span>
          </button>

          <button
            type="button"
            className={`unimart-mobile-nav-item ${isChatOpen ? 'active' : ''}`}
            onClick={() => {
              setMobileActiveTab('chats');
              setIsUserMenuOpen(false);
              setIsNotificationsOpen(false);
              setIsCartOpen(false);
              if (toggleChat) toggleChat();
            }}
            aria-label={`Chats${unreadTotal > 0 ? `, ${formatCount(unreadTotal, 'unread message')}` : ''}`}
            aria-pressed={Boolean(isChatOpen)}
          >
            <span className="unimart-mobile-nav-icon-wrap">
              <span className="material-symbols-outlined" aria-hidden="true">chat_bubble</span>
              {unreadTotal > 0 && (
                <span className="unimart-mobile-nav-badge" aria-hidden="true">{unreadTotal > 9 ? '9+' : unreadTotal}</span>
              )}
            </span>
            <span className="unimart-mobile-nav-label">Chats</span>
          </button>

          <button
            type="button"
            className={`unimart-mobile-nav-item ${isUserMenuOpen ? 'active' : ''}`}
            onClick={() => {
              setMobileActiveTab('profile');
              setIsNotificationsOpen(false);
              setIsCartOpen(false);
              if (!user) {
                handleGoToLogin();
              } else {
                setIsUserMenuOpen((prev) => !prev);
              }
            }}
            aria-label={user ? 'Account Profile' : 'Sign In'}
            aria-expanded={user ? isUserMenuOpen : undefined}
          >
            <span className="material-symbols-outlined">{user ? 'person' : 'login'}</span>
            <span className="unimart-mobile-nav-label">{user ? 'Profile' : 'Sign In'}</span>
          </button>
        </nav>
      )}

      <MeetupReviewModal
        isOpen={isMeetupReviewOpen}
        onClose={closeMeetupReview}
        eligibleItems={eligibleCartItems}
        subtotal={cartSubtotal}
        onOpenSellerChat={async (targetItem, draftText) => {
          if (openChatWithItem && targetItem) {
            await Promise.resolve(openChatWithItem(targetItem, { draftText }));
          }
          if (closeMeetupReview) closeMeetupReview();
        }}
      />

      <FeedbackModal
        isOpen={isFeedbackOpen}
        onClose={() => setIsFeedbackOpen(false)}
        user={user}
      />

      {pendingAdminNotif &&
        (typeof document !== 'undefined'
          ? createPortal(
              <div
                className="unimart-listing-modal-backdrop"
                style={{ zIndex: 1080 }}
                onMouseDown={(e) => {
                  if (e.target === e.currentTarget) setPendingAdminNotif(null);
                }}
                role="presentation"
              >
                <div
                  className="card shadow-lg border-0 rounded-4 p-4"
                  style={{ maxWidth: '420px', width: '100%' }}
                  role="dialog"
                  aria-modal="true"
                  aria-label="Switch to Admin Mode"
                >
                  <div className="d-flex align-items-center gap-2 mb-2">
                    <span className="material-symbols-outlined text-danger">admin_panel_settings</span>
                    <h2 className="h6 fw-bold mb-0">Switch to Admin Mode?</h2>
                  </div>
                  <p className="small text-muted mb-3">
                    You are currently browsing in <strong>Student Mode</strong>. Opening{' '}
                    <strong>{pendingAdminNotif.title}</strong> requires switching to <strong>Admin Mode</strong>.
                  </p>
                  <div className="d-flex justify-content-end gap-2">
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                      onClick={() => setPendingAdminNotif(null)}
                    >
                      Stay in Student Mode
                    </button>
                    <button
                      type="button"
                      id="confirm-switch-admin-notif-btn"
                      className="btn btn-sm btn-danger rounded-pill px-3 fw-semibold"
                      onClick={() => {
                        const targetUrl = pendingAdminNotif.linkTo || '/admin';
                        setPendingAdminNotif(null);
                        setWorkspaceMode?.('admin');
                        navigate?.(targetUrl);
                      }}
                    >
                      Switch & Open
                    </button>
                  </div>
                </div>
              </div>,
              document.body
            )
          : null)}
    </>
  );
});

export default Navbar;
