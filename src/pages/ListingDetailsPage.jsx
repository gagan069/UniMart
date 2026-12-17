import React, { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';
import { useSelector, useDispatch } from 'react-redux';
import { useTheme } from '../context/themeContextState.js';
import { useAuth } from '../context/authContextState.js';
import { useChatSummary } from '../context/chatContextState.js';
import { useCart } from '../context/cartContextState.js';
import { canManageListing, isListingOwner } from '../lib/permissions.js';
import { useBlockingLoadingEffect } from '../lib/loadingTracker.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { categories } from '../lib/categories.js';
import { listingsApi } from '../api/listingsApi.js';
import { isAbortError } from '../api/httpClient.js';
import {
  CATEGORY_THEME_MAP,
  resolveCategoryId,
  getDisplaySellerName,
  isUserListingOwner,
  formatListingPrice
} from '../lib/constants.js';
import {
  canViewListingDetails,
  getListingSavings,
  getRelatedListings
} from '../lib/listingUtils.js';
import { recordRecentlyViewed } from '../lib/recentlyViewed.js';
import {
  canUseNativeShare,
  copyListingLink,
  getWhatsAppListingShareUrl,
  isShareablePublicListing,
  shareListingNative
} from '../lib/shareUtils.js';
import {
  fetchListings,
  updateListing as updateListingAction,
  deleteListing as deleteListingAction,
  upsertListing,
  getActionErrorMessage,
  isConflictPayload
} from '../store/slices/listingsSlice.js';
import { toggleWishlistItem } from '../store/slices/wishlistSlice.js';
import {
  savePendingAuthIntent,
  consumePendingAuthIntent,
  peekPendingAuthIntent,
  sanitizeInternalPath
} from '../lib/pendingAuthIntent.js';
import {
  selectListingById,
  selectVisibleListings,
  selectListingsStatus,
  selectListingsError,
  selectAllListings,
  selectWishlistItems,
  selectWishlistStatus
} from '../store/selectors.js';
import { useListingForm } from '../hooks/useListingForm.js';

import Navbar from '../components/Navbar.jsx';
import ToastAlert from '../components/ToastAlert.jsx';
import ProductImageGallery from '../components/ProductImageGallery.jsx';
import RelatedListings from '../components/RelatedListings.jsx';
import ReportModal from '../components/ReportModal.jsx';
import SellerReputationSection from '../components/SellerReputationSection.jsx';
import FloatingChatButton from '../components/chat/FloatingChatButton.jsx';
import '../Dashboard.css';
import './ListingDetailsPage.css';

const SellListingModal = lazy(() => import('../components/SellListingModal/SellListingModal.jsx'));
const ChatModal = lazy(() => import('../components/chat/ChatModal.jsx'));

function formatListedDate(isoString) {
  if (!isoString) return null;
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  }).format(date);
}

export default function ListingDetailsPage({ isModal = false, onClose = null } = {}) {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const dispatch = useDispatch();

  const { theme, toggleTheme } = useTheme();
  const { user, authStatus, logout, isStudentModeActive = false } = useAuth() || {};
  const { openChatWithItem, closeChat, isOpen: isChatOpen, isMinimized: isChatMinimized } = useChatSummary();
  const {
    adminAlert,
    setAdminAlert,
    hideAdminAlert,
    handleAddToCart,
    addNotification
  } = useCart();

  const [navSearchQuery, setNavSearchQuery] = useState('');
  const [hasLoadedChat, setHasLoadedChat] = useState(false);
  const [reportModalConfig, setReportModalConfig] = useState(null); // { type: 'listing' | 'seller' }
  const [isShareMenuOpen, setIsShareMenuOpen] = useState(false);
  const [sellerOtherItems, setSellerOtherItems] = useState([]);

  if (isChatOpen && !isChatMinimized && !hasLoadedChat) {
    setHasLoadedChat(true);
  }

  const reduxItem = useSelector(selectListingById(id));
  const rawListings = useSelector(selectAllListings);
  const visibleListings = useSelector(selectVisibleListings(user, { studentMode: isStudentModeActive }));
  const reduxListingsStatus = useSelector(selectListingsStatus);
  const reduxListingsError = useSelector(selectListingsError);
  const wishlistIds = useSelector(selectWishlistItems);
  const wishlistStatus = useSelector(selectWishlistStatus);

  const [detailState, setDetailState] = useState({
    item: null,
    status: IS_DEMO_MODE ? 'succeeded' : 'loading',
    error: null,
    errorCode: null,
    relatedPool: []
  });
  const [detailRefreshNonce, setDetailRefreshNonce] = useState(0);
  const triggerDetailRefresh = useCallback(() => {
    setDetailRefreshNonce((n) => n + 1);
  }, []);

  const item = IS_DEMO_MODE ? reduxItem : (detailState.item || reduxItem);
  const listingsStatus = IS_DEMO_MODE ? reduxListingsStatus : detailState.status;
  const listingsError = IS_DEMO_MODE ? reduxListingsError : detailState.error;

  const listingForm = useListingForm({
    user,
    productList: item ? [item, ...rawListings.filter((r) => String(r.id) !== String(item.id))] : rawListings,
    dispatch,
    setAdminAlert,
    onNotify: addNotification,
    onMutationSuccess: (updatedItem) => {
      if (updatedItem) {
        setDetailState((prev) => ({ ...prev, item: updatedItem, status: 'succeeded', error: null }));
      }
      triggerDetailRefresh();
    }
  });

  // Scroll to top when opening or switching listing details (standalone page only)
  useEffect(() => {
    if (!isModal) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [id, isModal]);

  const userId = user?.id || null;
  const userRole = user?.role || null;
  const currentAuthKey = `${userId || 'guest'}:${userRole || 'none'}`;
  const prevAuthKeyRef = useRef(currentAuthKey);

  // Load Demo Mode listings or direct Backend Mode listing details + category related items
  useEffect(() => {
    if (IS_DEMO_MODE) {
      if (reduxListingsStatus === 'idle' || prevAuthKeyRef.current !== currentAuthKey) {
        if (!IS_DEMO_MODE && authStatus === 'loading') {
      return undefined;
    }

    prevAuthKeyRef.current = currentAuthKey;
        dispatch(fetchListings({ currentUser: user, studentMode: isStudentModeActive }));
      }
      return undefined;
    }

    if (!IS_DEMO_MODE && authStatus === 'loading') {
      return undefined;
    }

    prevAuthKeyRef.current = currentAuthKey;
    const controller = new AbortController();
    let settled = false;

    Promise.resolve().then(() => {
      if (!settled && !controller.signal.aborted) {
        setDetailState((prev) => ({
          ...prev,
          status: 'loading',
          error: null,
          errorCode: null
        }));
      }
    });

    listingsApi
      .getListingById(id, user, { signal: controller.signal })
      .then((res) => {
        settled = true;
        if (controller.signal.aborted) return;
        const fetched = res.data;
        dispatch(upsertListing(fetched));
        setDetailState((prev) => ({
          ...prev,
          item: fetched,
          status: 'succeeded',
          error: null,
          errorCode: null
        }));

        if (fetched?.category_id) {
          listingsApi
            .getPublicListings({ category: fetched.category_id, pageSize: 12 }, { signal: controller.signal })
            .then((relRes) => {
              if (!controller.signal.aborted) {
                setDetailState((prev) => ({ ...prev, relatedPool: relRes.items || [] }));
              }
            })
            .catch(() => {});
        }
        if (fetched?.seller_id) {
          listingsApi
            .getSellerPublicListings(fetched.seller_id, { excludeListingId: fetched.id, limit: 6 }, { signal: controller.signal })
            .then((sRes) => {
              if (!controller.signal.aborted) {
                setSellerOtherItems(sRes.items || []);
              }
            })
            .catch(() => {});
        }
      })
      .catch((err) => {
        settled = true;
        if (isAbortError(err) || controller.signal.aborted) return;
        if (err?.status === 404 || err?.status === 403) {
          setDetailState({
            item: null,
            status: 'succeeded',
            error: null,
            errorCode: err.status === 403 ? 'restricted' : 'not_found',
            relatedPool: []
          });
        } else {
          setDetailState((prev) => ({
            ...prev,
            item: null,
            status: 'failed',
            error: err.message || 'Unable to load listing details.',
            errorCode: null
          }));
        }
      });

    return () => controller.abort();
  }, [dispatch, id, reduxListingsStatus, authStatus, currentAuthKey, user, isStudentModeActive, detailRefreshNonce]);

  const backTarget = sanitizeInternalPath(
    location.state?.from || peekPendingAuthIntent()?.returnFrom,
    '/'
  );

  const redirectGuestToLogin = useCallback(
    (action = null, targetPath = `${location.pathname}${location.search}`) => {
      if (closeChat) closeChat();
      const preservedFrom =
        typeof location.state?.from === 'string'
          ? sanitizeInternalPath(location.state.from, null)
          : null;
      savePendingAuthIntent({
        returnTo: targetPath,
        returnFrom: preservedFrom,
        action
      });
      navigate('/login', {
        state: {
          from: targetPath,
          returnFrom: preservedFrom
        }
      });
    },
    [closeChat, location.pathname, location.search, location.state, navigate]
  );

  const handleSellClickWithAuth = useCallback(() => {
    if (!user) {
      redirectGuestToLogin({ type: 'open_sell' });
      return false;
    }
    return listingForm.openSellModal();
  }, [user, redirectGuestToLogin, listingForm]);

  const handleGoToLogin = () => {
    if (closeChat) closeChat();
    navigate('/login');
  };

  const lastRecordedViewIdRef = useRef(null);
  useEffect(() => {
    if (!item?.id || item?.status !== 'approved') return;
    recordRecentlyViewed(user, item.id);
    if (isUserListingOwner(item, user)) return;
    const viewSig = `${item.id}:${user?.id || 'guest'}`;
    if (lastRecordedViewIdRef.current === viewSig) return;
    lastRecordedViewIdRef.current = viewSig;
    listingsApi.recordListingView(item.id, { user });
  }, [item, user]);

  useEffect(() => {
    document.title = item ? `${item.title} | UNIMART` : 'Listing Details | UNIMART';
    return () => {
      document.title = 'UNIMART | College Campus Marketplace';
    };
  }, [item]);

  const handleBackToMarketplace = () => {
    if (isModal && onClose) {
      onClose();
      return;
    }
    navigate(backTarget);
  };

  const handleNavSearchSubmit = (qValue) => {
    const trimmed = (qValue || '').trim();
    if (trimmed) {
      navigate(`/?q=${encodeURIComponent(trimmed)}`);
    } else {
      navigate('/');
    }
  };

  const handleOpenListing = (targetItem) => {
    if (!targetItem) return;
    navigate(`/listing/${targetItem.id}`, {
      state: {
        from: backTarget,
        ...(location.state?.backgroundLocation ? { backgroundLocation: location.state.backgroundLocation } : {})
      }
    });
  };

  const handleWishlistClick = async (e, targetItem = item) => {
    if (e) e.stopPropagation();
    if (!user) {
      redirectGuestToLogin({ type: 'save', listingId: targetItem?.id });
      return;
    }
    if (!targetItem) return;
    const actionResult = await dispatch(
      toggleWishlistItem({ userId: user.id, listingId: targetItem.id })
    );
    if (toggleWishlistItem.fulfilled.match(actionResult)) {
      if (actionResult.payload?.stale) return;
      const saved = actionResult.payload?.saved;
      setAdminAlert({
        type: saved ? 'success' : 'info',
        text: saved
          ? `Saved "${targetItem.title}" to your wishlist.`
          : `Removed "${targetItem.title}" from Saved Items.`
      });
    } else {
      setAdminAlert({
        type: 'info',
        text: getActionErrorMessage(actionResult.payload, 'Unable to update saved items right now.')
      });
    }
  };

  const handleChatClick = (e, targetItem = item) => {
    if (e) e.stopPropagation();
    if (!targetItem) return;
    if (!user) {
      redirectGuestToLogin({ type: 'open_chat', listingId: targetItem.id });
      return;
    }
    if (isUserListingOwner(targetItem, user)) {
      setAdminAlert({
        type: 'info',
        text: 'This is your own listing! You can manage it directly here or under "My Listings".'
      });
      return;
    }
    Promise.resolve(openChatWithItem(targetItem)).catch((err) => {
      setAdminAlert({
        type: 'warning',
        text: err?.message || 'Unable to open chat for this listing.'
      });
    });
  };

  const handleBuyClick = (e, targetItem = item) => {
    if (e) e.stopPropagation();
    if (!targetItem) return;
    if (!user) {
      redirectGuestToLogin({ type: 'add_to_cart', listingId: targetItem.id });
      return;
    }
    if (targetItem.status === 'sold') {
      setAdminAlert({
        type: 'warning',
        text: 'This listing has already been sold.'
      });
      return;
    }
    if (targetItem.status && targetItem.status !== 'approved' && targetItem.status !== 'reserved') {
      setAdminAlert({
        type: 'warning',
        text: 'This listing is not currently available for cart meetup.'
      });
      return;
    }
    handleAddToCart(targetItem);
  };

  // Replay pending guest intent after returning from login
  useEffect(() => {
    if (!user || listingsStatus !== 'succeeded') return;
    if (wishlistStatus !== 'succeeded' && wishlistStatus !== 'failed') return;

    const intent = consumePendingAuthIntent();
    if (!intent?.action) return;

    const { type, listingId } = intent.action;
    if (type === 'open_sell') {
      listingForm.openSellModal();
      return undefined;
    }

    let cancelled = false;
    const executeReplay = async () => {
      let target = listingId
        ? rawListings.find((l) => String(l.id) === String(listingId))
        : item;
      if (!target && listingId && !IS_DEMO_MODE) {
        try {
          const fetched = await listingsApi.getListingById(listingId, user);
          target = fetched.data;
        } catch {
          target = null;
        }
      }
      if (cancelled) return;
      if (!target) {
        setAdminAlert({
          type: 'warning',
          text: 'That listing is no longer available.'
        });
        return;
      }

      if (type === 'save') {
        if (wishlistIds.includes(String(target.id))) {
          setAdminAlert({
            type: 'info',
            text: `"${target.title}" is already in your Saved Items.`
          });
        } else {
          dispatch(toggleWishlistItem({ userId: user.id, listingId: target.id }));
          setAdminAlert({
            type: 'success',
            text: `Saved "${target.title}" to your wishlist.`
          });
        }
        return;
      }
      if (type === 'add_to_cart') {
        handleAddToCart(target);
        return;
      }
      if (type === 'open_chat') {
        if (isUserListingOwner(target, user)) {
          setAdminAlert({
            type: 'info',
            text: 'This is your own listing! You can manage it directly here or under "My Listings".'
          });
        } else {
          try {
            await openChatWithItem(target);
          } catch (err) {
            if (!cancelled) {
              setAdminAlert({
                type: 'warning',
                text: err?.message || 'Unable to start a chat for this listing.'
              });
            }
          }
        }
      }
    };

    executeReplay();
    return () => {
      cancelled = true;
    };
  }, [
    user,
    listingsStatus,
    wishlistStatus,
    rawListings,
    item,
    wishlistIds,
    dispatch,
    handleAddToCart,
    openChatWithItem,
    listingForm,
    setAdminAlert
  ]);

  const handleToggleSoldClick = async () => {
    if (!item || !canManageListing(user, item)) return;
    const nextStatus = item.status === 'sold' ? 'approved' : 'sold';
    const res = await dispatch(
      updateListingAction({
        id: item.id,
        updates: {
          status: nextStatus,
          expectedListingVersion: item.version,
          existingListing: item
        },
        currentUser: user
      })
    );
    if (updateListingAction.fulfilled.match(res)) {
      if (res.payload?.data) {
        setDetailState((prev) => ({ ...prev, item: res.payload.data }));
      }
      triggerDetailRefresh();
      addNotification?.({
        eventKey: `status_${item.id}_${nextStatus}_${Date.now()}`,
        title: nextStatus === 'sold' ? 'Listing Marked as Sold' : 'Listing Relisted',
        desc:
          nextStatus === 'sold'
            ? `"${item.title}" is now marked as Sold.`
            : `"${item.title}" is available in the catalog again.`,
        icon: nextStatus === 'sold' ? 'sell' : 'check_circle',
        listingId: String(item.id),
        linkTo: `/listing/${item.id}`
      });
      setAdminAlert({
        type: 'success',
        text: nextStatus === 'sold' ? `"${item.title}" marked as Sold.` : `"${item.title}" marked as Available.`
      });
    } else {
      if (isConflictPayload(res.payload)) {
        triggerDetailRefresh();
      }
      setAdminAlert({
        type: 'danger',
        text: getActionErrorMessage(res.payload, 'Unable to update listing status.')
      });
    }
  };

  const handleDeleteClick = async () => {
    if (!item || !canManageListing(user, item)) return;
    const confirmed = window.confirm(`Delete '${item.title}'? This can't be undone.`);
    if (!confirmed) return;
    const res = await dispatch(deleteListingAction({ id: item.id, currentUser: user, version: item.version }));
    if (deleteListingAction.fulfilled.match(res)) {
      addNotification?.({
        eventKey: `delete_${item.id}_${Date.now()}`,
        title: 'Listing Removed',
        desc: `"${item.title}" was deleted from your listings.`,
        icon: 'delete'
      });
      setAdminAlert({
        type: 'success',
        text: 'Listing deleted'
      });
      navigate(backTarget);
    } else {
      if (isConflictPayload(res.payload)) {
        triggerDetailRefresh();
      }
      setAdminAlert({
        type: 'danger',
        text: getActionErrorMessage(res.payload, 'Failed to delete listing. Please try again.')
      });
    }
  };

  const relatedListings = useMemo(() => {
    const pool = !IS_DEMO_MODE && detailState.relatedPool.length > 0 ? detailState.relatedPool : visibleListings;
    return getRelatedListings(item, pool, 6);
  }, [item, detailState.relatedPool, visibleListings]);

  const moreFromSellerListings = useMemo(() => {
    if (!item?.seller_id) return [];
    if (IS_DEMO_MODE) {
      return visibleListings
        .filter(
          (cand) =>
            cand &&
            String(cand.id) !== String(item.id) &&
            String(cand.seller_id || cand.sellerId) === String(item.seller_id) &&
            cand.status === 'approved'
        )
        .slice(0, 6);
    }
    return sellerOtherItems.filter((cand) => String(cand.id) !== String(item.id));
  }, [item, visibleListings, sellerOtherItems]);

  const selectedCategoryObj = categories.find((c) => c.id === listingForm.formData.category_id);
  const isBooksCategory = selectedCategoryObj?.name === 'Books & Notes' || selectedCategoryObj?.id === 'books-notes';

  const isLoadingView = (listingsStatus === 'loading' || listingsStatus === 'idle') && !item;
  useBlockingLoadingEffect(isLoadingView, 'details');
  const isErrorView = listingsStatus === 'failed' && !item;
  const accessCheck = useMemo(() => canViewListingDetails(item, user), [item, user]);

  // Derived safe details (computed only when allowed)
  const isAllowed = Boolean(item && accessCheck.allowed);
  const photosList = isAllowed
    ? item.photos && item.photos.length > 0
      ? item.photos
      : item.image
      ? [item.image]
      : []
    : [];
  const itemCatId = isAllowed ? item.category_id || resolveCategoryId(item) : 'books-notes';
  const themeClass = CATEGORY_THEME_MAP[itemCatId] || item?.categoryTheme || 'theme-academic';
  const catObj = categories.find((c) => c.id === itemCatId);
  const subcategoryName = isAllowed
    ? item.subcategory || catObj?.subcategories?.find((s) => s.id === item.subcategory_id)?.name
    : null;
  const savings = isAllowed ? getListingSavings(item) : { amount: 0, percent: 0 };
  const isOwner = isAllowed && isUserListingOwner(item, user);
  const canOwnerManage = isAllowed && isListingOwner(user, item);
  const isSold = isAllowed && item.status === 'sold';
  const isNonPublicStatus = isAllowed && (item.status === 'pending' || item.status === 'rejected');
  const isCartDisabled = isSold || isNonPublicStatus;
  const isCurrentWishlisted = Boolean(user && item && wishlistIds.includes(String(item.id)));
  const meetupSpot = isAllowed ? item.meetupSpot || item.notes || item.meetup_spot || item.pickupSpot : null;
  const listedDate = isAllowed ? formatListedDate(item.created_at) : null;

  return (
    <div className="unimart-dashboard-wrap unimart-detail-page-wrap">
      {!isModal && (
        <Navbar
          handleGoToLogin={handleGoToLogin}
          searchQuery={navSearchQuery}
          setSearchQuery={setNavSearchQuery}
          categories={categories}
          selectedCategory="All"
          setSelectedCategory={(catId) => {
            navigate(catId === 'All' ? '/' : `/?category=${encodeURIComponent(catId)}`);
          }}
          visibleListings={visibleListings}
          onNavigateToListing={(target) => handleOpenListing(target)}
          handleSellClick={handleSellClickWithAuth}
          onSearchSubmit={handleNavSearchSubmit}
          onSavedClick={() => {
            if (!user) {
              redirectGuestToLogin(null, '/saved');
              return;
            }
            navigate('/saved');
          }}
          theme={theme}
          toggleTheme={toggleTheme}
          user={user}
          logout={logout}
          closeChat={closeChat}
          navigate={navigate}
          hideMobileBottomNav={isAllowed && !canOwnerManage}
        />
      )}

      <main id="main-content" tabIndex={-1} className="container-fluid px-lg-5 py-4 unimart-detail-main">
        <div className="unimart-detail-container">
          <ToastAlert toast={adminAlert} onClose={hideAdminAlert} />

          {/* Top Navigation Bar: Back to Marketplace + Category Breadcrumb */}
          <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 mb-4">
            <button
              type="button"
              className="unimart-back-link-btn"
              onClick={handleBackToMarketplace}
              id="back-to-marketplace-btn"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_back</span>
              <span>Back to Marketplace</span>
            </button>

            {isAllowed && (
              <nav aria-label="Breadcrumb" className="unimart-detail-breadcrumb d-none d-sm-flex align-items-center gap-2 small text-muted">
                <Link to={backTarget} className="text-decoration-none text-muted">
                  Marketplace
                </Link>
                <span aria-hidden="true">/</span>
                <Link
                  to={`/?category=${encodeURIComponent(itemCatId)}`}
                  className="text-decoration-none text-muted"
                >
                  {catObj?.name || item.category}
                </Link>
                {subcategoryName && (
                  <>
                    <span aria-hidden="true">/</span>
                    <span className="fw-medium">{subcategoryName}</span>
                  </>
                )}
              </nav>
            )}
          </div>

          {/* 1. Loading Skeleton (prevents false Not Found during initial fetch/refresh) */}
          {isLoadingView ? (
            <div className="unimart-detail-grid" aria-busy="true" aria-label="Loading listing details">
              <div className="unimart-skeleton-card" style={{ borderRadius: '22px', overflow: 'hidden' }}>
                <div className="unimart-skeleton-block" style={{ height: '400px', borderRadius: 0 }} />
              </div>
              <div className="d-flex flex-column gap-3 p-2">
                <div className="unimart-skeleton-block" style={{ height: '24px', width: '40%' }} />
                <div className="unimart-skeleton-block" style={{ height: '38px', width: '82%' }} />
                <div className="unimart-skeleton-block" style={{ height: '34px', width: '45%' }} />
                <div className="unimart-skeleton-block" style={{ height: '120px', width: '100%' }} />
                <div className="unimart-skeleton-block" style={{ height: '48px', width: '100%' }} />
              </div>
            </div>
          ) : isErrorView ? (
            /* 2. Failed Fetch State */
            <div className="unimart-empty-state" role="alert">
              <div className="unimart-empty-icon-box">
                <span className="material-symbols-outlined" style={{ fontSize: '36px', color: 'var(--unimart-danger)' }}>
                  error_outline
                </span>
              </div>
              <h4 className="fw-bold mb-1">Unable to Load Listing</h4>
              <p className="text-muted small mb-3 text-center" style={{ maxWidth: '440px' }}>
                {listingsError || 'Something went wrong while retrieving listing details.'}
              </p>
              <div className="d-flex flex-wrap gap-2 justify-content-center">
                <button
                  type="button"
                  className="btn btn-dark rounded-pill px-4 py-2 fw-semibold btn-sm d-inline-flex align-items-center gap-2"
                  onClick={() => (IS_DEMO_MODE ? dispatch(fetchListings({ currentUser: user })) : triggerDetailRefresh())}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>refresh</span>
                  <span>Try Again</span>
                </button>
                <button
                  type="button"
                  className="btn btn-outline-secondary rounded-pill px-4 py-2 fw-semibold btn-sm"
                  onClick={() => navigate('/')}
                >
                  Return to Marketplace
                </button>
              </div>
            </div>
          ) : !isAllowed ? (
            /* 3. Invalid, Deleted, Missing, or Non-Public Listing Guard */
            <div className="unimart-empty-state" role="status">
              <div className="unimart-empty-icon-box">
                <span className="material-symbols-outlined" style={{ fontSize: '38px', color: 'var(--unimart-maroon)' }}>
                  {accessCheck.reason === 'restricted' ? 'lock' : 'inventory_2'}
                </span>
              </div>
              <h4 className="fw-bold mb-1">
                {accessCheck.reason === 'restricted' ? 'Listing Not Publicly Available' : 'Listing Not Found'}
              </h4>
              <p className="text-muted small mb-3 text-center" style={{ maxWidth: '480px' }}>
                {accessCheck.reason === 'restricted'
                  ? 'This listing is currently awaiting campus admin review or is private to its creator.'
                  : 'This listing may have been removed, expired, or created only in another browser’s local demo session.'}
              </p>
              <button
                type="button"
                className="unimart-sell-btn px-4 py-2"
                onClick={handleBackToMarketplace}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>storefront</span>
                <span>Return to Marketplace</span>
              </button>
            </div>
          ) : (
            /* 4. Valid Product Details Experience */
            <>
              <div className="unimart-detail-grid">
                {/* Left Column: Enhanced Image Gallery */}
                <div className="unimart-detail-gallery-col">
                  <ProductImageGallery
                    photos={photosList}
                    title={item.title}
                    categoryIcon={item.icon || catObj?.icon}
                    condition={item.condition}
                    themeClass={themeClass}
                  />
                </div>

                {/* Right Column: Info, Pricing, Seller, Actions */}
                <div className="unimart-detail-info-col">
                  <div className="unimart-detail-info-card">
                    {/* Status Notices */}
                    {isSold && (
                      <div className="unimart-detail-status-banner banner-sold mb-3" role="status">
                        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>sell</span>
                        <span>This item has been marked as Sold.</span>
                      </div>
                    )}
                    {item.status === 'pending' && (
                      <div className="unimart-detail-status-banner banner-pending mb-3" role="status">
                        <span className="material-symbols-outlined unimart-timer-pulse" style={{ fontSize: '18px' }}>schedule</span>
                        <span>Pending campus admin approval — visible only to you and admins.</span>
                      </div>
                    )}
                    {item.status === 'rejected' && (
                      <div className="unimart-detail-status-banner banner-rejected mb-3" role="status">
                        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>cancel</span>
                        <span>
                          This listing was rejected during review
                          {item.rejection_reason ? `: ${item.rejection_reason}` : '.'}
                        </span>
                      </div>
                    )}
                    {isOwner && item.hasPendingEdit && (
                      <div className="unimart-detail-status-banner banner-pending mb-3" role="status">
                        <span className="material-symbols-outlined unimart-timer-pulse" style={{ fontSize: '18px' }}>schedule</span>
                        <span>Your proposed edits are awaiting campus admin approval.</span>
                      </div>
                    )}

                    {/* Category & Badges Row */}
                    <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 mb-2">
                      <div className="d-flex align-items-center flex-wrap gap-2">
                        <span className="unimart-detail-cat-label">
                          {catObj?.name || item.category}
                          {subcategoryName ? ` • ${subcategoryName}` : ''}
                        </span>
                        {item.badge && (
                          <span className="unimart-badge-chip">{item.badge}</span>
                        )}
                        {item.isNegotiable && (
                          <span className="unimart-badge-chip">Negotiable</span>
                        )}
                      </div>

                      <div className="d-flex align-items-center gap-2">
                        <button
                          type="button"
                          className={`unimart-detail-wishlist-pill${isCurrentWishlisted ? ' is-wishlisted' : ''}`}
                          onClick={(e) => handleWishlistClick(e, item)}
                          aria-label={isCurrentWishlisted ? 'Remove item from saved wishlist' : 'Save item to wishlist'}
                          aria-pressed={isCurrentWishlisted}
                          title={isCurrentWishlisted ? 'Saved to wishlist' : 'Save to wishlist'}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                            {isCurrentWishlisted ? 'favorite' : 'favorite_border'}
                          </span>
                          <span>{isCurrentWishlisted ? 'Saved' : 'Save'}</span>
                        </button>
                        {isShareablePublicListing(item) && (
                          <div className="position-relative">
                            <button
                              type="button"
                              id="detail-share-btn"
                              className="btn btn-sm btn-outline-secondary rounded-pill d-inline-flex align-items-center gap-1"
                              onClick={() => setIsShareMenuOpen((prev) => !prev)}
                              aria-expanded={isShareMenuOpen}
                              title="Share listing"
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>share</span>
                              <span className="d-none d-sm-inline">Share</span>
                            </button>
                            {isShareMenuOpen && (
                              <div
                                className="card shadow-lg border rounded-3 p-1 position-absolute end-0 mt-1"
                                style={{ minWidth: '185px', zIndex: 30 }}
                                role="menu"
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  id="share-copy-link-btn"
                                  className="dropdown-item rounded-2 d-flex align-items-center gap-2 small py-2"
                                  onClick={async () => {
                                    setIsShareMenuOpen(false);
                                    const res = await copyListingLink(item);
                                    if (res.ok) {
                                      setAdminAlert({ type: 'success', text: 'Product link copied to clipboard.' });
                                    } else {
                                      setAdminAlert({
                                        type: 'error',
                                        text: 'Unable to copy link automatically. Please copy the URL from your browser address bar.'
                                      });
                                    }
                                  }}
                                >
                                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>content_copy</span>
                                  <span>Copy product link</span>
                                </button>
                                <a
                                  href={getWhatsAppListingShareUrl(item)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  role="menuitem"
                                  id="share-whatsapp-link"
                                  className="dropdown-item rounded-2 d-flex align-items-center gap-2 small py-2"
                                  onClick={() => setIsShareMenuOpen(false)}
                                >
                                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>chat</span>
                                  <span>Share on WhatsApp</span>
                                </a>
                                {canUseNativeShare() && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    id="share-native-btn"
                                    className="dropdown-item rounded-2 d-flex align-items-center gap-2 small py-2"
                                    onClick={async () => {
                                      setIsShareMenuOpen(false);
                                      const res = await shareListingNative(item);
                                      if (!res.ok && !res.cancelled) {
                                        setAdminAlert({
                                          type: 'error',
                                          text: 'Device sharing is unavailable here. Try Copy product link instead.'
                                        });
                                      }
                                    }}
                                  >
                                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>share</span>
                                    <span>More share options</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                        {!isOwner && !isNonPublicStatus && (
                          <button
                            type="button"
                            id="detail-report-listing-btn"
                            className="btn btn-sm btn-outline-secondary rounded-pill d-inline-flex align-items-center gap-1"
                            onClick={() => {
                              if (!user) {
                                redirectGuestToLogin(null, `/listing/${item.id}`);
                                return;
                              }
                              setReportModalConfig({ type: 'listing' });
                            }}
                            title="Report this listing"
                            aria-label="Report this listing"
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>flag</span>
                            <span className="d-none d-sm-inline">Report</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Title */}
                    <h1 className="unimart-detail-title">{item.title}</h1>

                    {/* Pricing & Savings */}
                    <div className="unimart-detail-price-block">
                      <div className="d-flex align-items-baseline flex-wrap gap-2">
                        <span className="unimart-detail-price">
                          {formatListingPrice(item.price)}
                        </span>
                        {savings.amount > 0 && (
                          <span className="unimart-detail-orig-price">
                            ₹{Number(item.origPrice ?? item.original_price).toLocaleString('en-IN')}
                          </span>
                        )}
                        {savings.percent > 0 && (
                          <span className="unimart-discount-tag">
                            Save ₹{savings.amount.toLocaleString('en-IN')} ({savings.percent}% OFF)
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Availability & Action Buttons (Inline on Desktop or Owner View; Mobile buyer uses compact sticky bar) */}
                    <div className={canOwnerManage ? 'unimart-detail-actions mt-3' : 'unimart-detail-actions mt-3 d-none d-md-block'}>
                      {canOwnerManage ? (
                        <div className="d-flex flex-wrap gap-2">
                          {(item.status === 'approved' || item.status === 'sold') && (
                            <button
                              type="button"
                              className="btn btn-outline-secondary rounded-pill px-3 py-2 fw-semibold d-inline-flex align-items-center gap-2 flex-fill justify-content-center"
                              onClick={handleToggleSoldClick}
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                                {isSold ? 'published_with_changes' : 'sell'}
                              </span>
                              <span>{isSold ? 'Mark as Available' : 'Mark as Sold'}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-outline-primary rounded-pill px-3 py-2 fw-semibold d-inline-flex align-items-center gap-2 flex-fill justify-content-center"
                            onClick={(e) => listingForm.handleEditListingClick(e, item)}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>edit</span>
                            <span>{item.status === 'rejected' ? 'Edit & Resubmit' : 'Edit Listing'}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline-danger rounded-pill px-3 py-2 fw-semibold d-inline-flex align-items-center gap-2 justify-content-center"
                            onClick={handleDeleteClick}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>delete</span>
                            <span>Delete</span>
                          </button>
                        </div>
                      ) : (
                        <div className="d-flex flex-wrap gap-2">
                          <button
                            type="button"
                            id="detail-add-to-cart-btn"
                            className="unimart-sell-btn flex-fill justify-content-center py-2 px-4"
                            disabled={isCartDisabled}
                            onClick={(e) => handleBuyClick(e, item)}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>add_shopping_cart</span>
                            <span>{isSold ? 'Already Sold' : isNonPublicStatus ? 'Unavailable' : 'Add to Campus Cart'}</span>
                          </button>
                          <button
                            type="button"
                            id="detail-chat-seller-btn"
                            className="unimart-detail-chat-btn flex-fill justify-content-center py-2 px-4"
                            onClick={(e) => handleChatClick(e, item)}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>chat</span>
                            <span>Chat with Seller</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Key Attribute Grid (genuine fields only) */}
                    <div className="unimart-detail-specs mt-4">
                      {item.condition && (
                        <div className="unimart-spec-item">
                          <span className="material-symbols-outlined unimart-spec-icon">verified</span>
                          <div>
                            <div className="unimart-spec-label">Condition</div>
                            <div className="unimart-spec-val">{item.condition}</div>
                          </div>
                        </div>
                      )}

                      {meetupSpot && (
                        <div className="unimart-spec-item">
                          <span className="material-symbols-outlined unimart-spec-icon">location_on</span>
                          <div>
                            <div className="unimart-spec-label">Campus Meetup Spot</div>
                            <div className="unimart-spec-val">{meetupSpot}</div>
                          </div>
                        </div>
                      )}

                      <div className="unimart-spec-item">
                        <span className="material-symbols-outlined unimart-spec-icon">person</span>
                        <div>
                          <div className="unimart-spec-label">Listed By</div>
                          <div className="unimart-spec-val d-flex align-items-center justify-content-between gap-2 flex-wrap">
                            <span>
                              {getDisplaySellerName(item, user)}
                              {item.seller_department && !String(item.seller || '').includes(item.seller_department)
                                ? ` • ${item.seller_department}`
                                : ''}
                            </span>
                            {!isOwner && item.seller_id && (
                              <button
                                type="button"
                                id="detail-report-seller-btn"
                                className="btn btn-link btn-sm px-2 py-0 text-muted text-decoration-none d-inline-flex align-items-center gap-1"
                                style={{ fontSize: '0.75rem', minHeight: '24px' }}
                                onClick={() => {
                                  if (!user) {
                                    redirectGuestToLogin(null, `/listing/${item.id}`);
                                    return;
                                  }
                                  setReportModalConfig({ type: 'seller' });
                                }}
                              >
                                <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>flag</span>
                                <span>Report seller</span>
                              </button>
                            )}
                          </div>
                          <div className="small text-muted mt-1">
                            {item.sellerSummary?.ratingCount > 0 ? (
                              <a href="#seller-reputation-section" className="text-decoration-none text-muted fw-semibold">
                                ★ {Number(item.sellerSummary.ratingAvg).toFixed(1)} ({item.sellerSummary.ratingCount})
                              </a>
                            ) : (
                              <span>Not rated yet</span>
                            )}
                          </div>
                        </div>
                      </div>

                      {listedDate && (
                        <div className="unimart-spec-item">
                          <span className="material-symbols-outlined unimart-spec-icon">calendar_today</span>
                          <div>
                            <div className="unimart-spec-label">Listed On</div>
                            <div className="unimart-spec-val">{listedDate}</div>
                          </div>
                        </div>
                      )}

                      {item.hasNotes && (
                        <div className="unimart-spec-item">
                          <span className="material-symbols-outlined unimart-spec-icon">edit_note</span>
                          <div>
                            <div className="unimart-spec-label">Study Material</div>
                            <div className="unimart-spec-val">Includes highlighting / handwritten notes</div>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Full Product Description */}
                    {item.description && (
                      <div className="unimart-detail-desc-section mt-4 pt-3 border-top">
                        <h2 className="h6 fw-bold mb-2">About this item</h2>
                        <p className="unimart-detail-desc-text mb-0">{item.description}</p>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Seller Reputation & Reviews */}
              {isAllowed && item.seller_id && (
                <SellerReputationSection
                  sellerId={item.seller_id}
                  sellerName={getDisplaySellerName(item, user)}
                  sellerDepartment={item.seller_department}
                  initialSellerSummary={item.sellerSummary || null}
                  user={user}
                  isStudentModeActive={isStudentModeActive}
                  onReportSeller={
                    !isOwner
                      ? () => {
                          if (!user) {
                            redirectGuestToLogin(null, `/listing/${item.id}`);
                            return;
                          }
                          setReportModalConfig({ type: 'seller' });
                        }
                      : null
                  }
                />
              )}

              {/* More Listings from Same Seller */}
              {moreFromSellerListings.length > 0 && (
                <RelatedListings
                  sectionId="more-from-seller-section"
                  title={`More from ${getDisplaySellerName(item, user)}`}
                  subtitle="Other approved campus listings from this seller"
                  actionLabel="View All"
                  onActionClick={() => {
                    onClose?.();
                    navigate(`/?sellerId=${encodeURIComponent(item.seller_id)}`);
                  }}
                  items={moreFromSellerListings}
                  user={user}
                  onOpenListing={handleOpenListing}
                  onWishlistClick={handleWishlistClick}
                  onChatClick={handleChatClick}
                  onBuyClick={handleBuyClick}
                />
              )}

              {/* Similar Product Recommendations */}
              <RelatedListings
                sectionId="similar-products-section"
                title="Similar Products"
                subtitle="More available campus items from similar categories"
                items={relatedListings}
                user={user}
                onOpenListing={handleOpenListing}
                onWishlistClick={handleWishlistClick}
                onChatClick={handleChatClick}
                onBuyClick={handleBuyClick}
              />
            </>
          )}
        </div>
      </main>

      {/* Mobile Compact Sticky Action Bar (< 768px) for viewable public listings */}
      {isAllowed && !canOwnerManage && (
        <div className="unimart-detail-mobile-sticky-bar d-md-none" role="region" aria-label="Listing quick actions">
          <div className="min-w-0">
            <div className="unimart-mobile-sticky-price">
              {formatListingPrice(item.price)}
            </div>
            <div className="text-muted text-truncate" style={{ fontSize: '0.72rem' }}>
              {meetupSpot || (catObj?.name || item.category)}
            </div>
          </div>
          <div className="d-flex align-items-center gap-2 flex-shrink-0">
            <button
              type="button"
              className="unimart-detail-chat-btn py-2 px-3"
              style={{ fontSize: '0.84rem' }}
              onClick={(e) => handleChatClick(e, item)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>chat</span>
              <span>Chat</span>
            </button>
            <button
              type="button"
              className="unimart-sell-btn py-2 px-3"
              style={{ fontSize: '0.84rem' }}
              disabled={isCartDisabled}
              onClick={(e) => handleBuyClick(e, item)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_shopping_cart</span>
              <span>{isSold ? 'Sold' : '+ Cart'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Sell / Edit Modal when managing own listing */}
      {listingForm.isSellModalOpen && (
        <Suspense fallback={null}>
          <SellListingModal
            isOpen={listingForm.isSellModalOpen}
            onClose={listingForm.closeSellModal}
            isEditing={listingForm.isEditing}
            currentStep={listingForm.currentStep}
            setCurrentStep={listingForm.setCurrentStep}
            isPublishedSuccess={listingForm.isPublishedSuccess}
            setIsPublishedSuccess={listingForm.setIsPublishedSuccess}
            editResultType={listingForm.editResultType}
            formData={listingForm.formData}
            setFormData={listingForm.setFormData}
            formErrors={listingForm.formErrors}
            categories={categories}
            selectedCategoryObj={selectedCategoryObj}
            isBooksCategory={isBooksCategory}
            handleFieldChange={listingForm.handleFieldChange}
            handleCategoryChange={listingForm.handleCategoryChange}
            handleBlur={listingForm.handleBlur}
            handleNextStep={listingForm.handleNextStep}
            conditionDropdownRef={listingForm.conditionDropdownRef}
            isConditionOpen={listingForm.isConditionOpen}
            setIsConditionOpen={listingForm.setIsConditionOpen}
            handleSelectCondition={listingForm.handleSelectCondition}
            handleMeetupChange={listingForm.handleMeetupChange}
            resetForm={listingForm.resetForm}
            fileInputRef={listingForm.fileInputRef}
            handlePhotoFiles={listingForm.handlePhotoFiles}
            isDragging={listingForm.isDragging}
            setIsDragging={listingForm.setIsDragging}
            handleMovePhoto={listingForm.handleMovePhoto}
            handleRemovePhoto={listingForm.handleRemovePhoto}
            handlePublishListing={listingForm.handlePublishListing}
            isSubmitting={listingForm.isSubmitting}
            submitError={listingForm.submitError}
          />
        </Suspense>
      )}

      {hasLoadedChat && (
        <Suspense fallback={null}>
          <ChatModal />
        </Suspense>
      )}
      {!listingForm.isSellModalOpen && <FloatingChatButton />}

      {item && (
        <ReportModal
          isOpen={Boolean(reportModalConfig)}
          onClose={() => setReportModalConfig(null)}
          type={reportModalConfig?.type || 'listing'}
          targetListingId={item.id}
          targetTitle={item.title}
          targetSellerId={item.seller_id}
          targetSellerName={getDisplaySellerName(item, user)}
          user={user}
        />
      )}
    </div>
  );
}
