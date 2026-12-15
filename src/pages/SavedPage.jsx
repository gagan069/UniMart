import React, { useEffect, useMemo, useState, lazy, Suspense } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { useTheme } from '../context/themeContextState.js';
import { useAuth } from '../context/authContextState.js';
import { useChatSummary } from '../context/chatContextState.js';
import { useCart } from '../context/cartContextState.js';
import { categories } from '../lib/categories.js';
import { isUserListingOwner } from '../lib/constants.js';
import { canManageListing } from '../lib/permissions.js';
import { canViewListingDetails } from '../lib/listingUtils.js';
import { notificationsApi } from '../api/notificationsApi.js';
import { savedSearchesApi } from '../api/savedSearchesApi.js';
import { serializeBrowseParams } from '../lib/listingUtils.js';
import { useBlockingLoadingEffect } from '../lib/loadingTracker.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import {
  fetchListings,
  updateListing as updateListingAction,
  deleteListing as deleteListingAction,
  getActionErrorMessage
} from '../store/slices/listingsSlice.js';
import { fetchWishlist, toggleWishlistItem, removeWishlistItem } from '../store/slices/wishlistSlice.js';
import {
  selectAllListings,
  selectListingsStatus,
  selectVisibleListings,
  selectWishlistItems,
  selectWishlistEntries,
  selectWishlistStatus,
  selectWishlistPendingIds
} from '../store/selectors.js';
import { useListingForm } from '../hooks/useListingForm.js';

import Navbar from '../components/Navbar.jsx';
import ListingCard from '../components/ListingCard.jsx';
import ToastAlert from '../components/ToastAlert.jsx';
import FloatingChatButton from '../components/chat/FloatingChatButton.jsx';
import '../Dashboard.css';
import './SavedPage.css';

const SellListingModal = lazy(() => import('../components/SellListingModal/SellListingModal.jsx'));
const ChatModal = lazy(() => import('../components/chat/ChatModal.jsx'));

export default function SavedPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const dispatch = useDispatch();
  const { theme, toggleTheme } = useTheme();
  const { user, logout, isStudentModeActive = false } = useAuth() || {};
  const { openChatWithItem, closeChat, isOpen: isChatOpen, isMinimized: isChatMinimized } = useChatSummary();
  const {
    adminAlert,
    setAdminAlert,
    hideAdminAlert,
    handleAddToCart,
    addNotification
  } = useCart();

  const [navSearchQuery, setNavSearchQuery] = useState('');
  const [cardPhotoIndex, setCardPhotoIndex] = useState({});
  const [hasLoadedChat, setHasLoadedChat] = useState(false);
  const [priceDropPref, setPriceDropPref] = useState(true);
  const [prefSaving, setPrefSaving] = useState(false);
  const [savedSearches, setSavedSearches] = useState([]);
  const [savedSearchesLoading, setSavedSearchesLoading] = useState(false);
  const [renamingId, setRenamingId] = useState(null);
  const [renameDraft, setRenameDraft] = useState('');

  if (isChatOpen && !isChatMinimized && !hasLoadedChat) {
    setHasLoadedChat(true);
  }

  const allListings = useSelector(selectAllListings);
  const visibleListings = useSelector(selectVisibleListings(user, { studentMode: isStudentModeActive }));
  const listingsStatus = useSelector(selectListingsStatus);
  const savedIds = useSelector(selectWishlistItems);
  const wishlistEntries = useSelector(selectWishlistEntries);
  const wishlistStatus = useSelector(selectWishlistStatus);
  const pendingToggleIds = useSelector(selectWishlistPendingIds);

  const listingForm = useListingForm({
    user,
    productList: IS_DEMO_MODE ? allListings : wishlistEntries,
    dispatch,
    setAdminAlert,
    onNotify: addNotification,
    onMutationSuccess: () => {
      if (!IS_DEMO_MODE && user?.id) dispatch(fetchWishlist(user.id));
    }
  });

  useEffect(() => {
    document.title = 'Saved Items | UNIMART';
    return () => {
      document.title = 'UNIMART | College Campus Marketplace';
    };
  }, []);

  useEffect(() => {
    if (IS_DEMO_MODE && listingsStatus === 'idle') {
      dispatch(fetchListings({ currentUser: user, studentMode: isStudentModeActive }));
    } else if (!IS_DEMO_MODE && user?.id) {
      dispatch(fetchWishlist(user.id));
    }
    if (user?.id) {
      notificationsApi
        .getPreferences(user)
        .then((prefs) => setPriceDropPref(prefs?.priceDrops !== false))
        .catch(() => {});

      Promise.resolve().then(() => setSavedSearchesLoading(true));
      savedSearchesApi
        .listSavedSearches(user)
        .then((res) => setSavedSearches(Array.isArray(res?.items) ? res.items : []))
        .catch(() => setSavedSearches([]))
        .finally(() => setSavedSearchesLoading(false));
    }
  }, [dispatch, listingsStatus, user, isStudentModeActive]);

  const handleTogglePriceDropPref = async () => {
    if (!user?.id || prefSaving) return;
    const nextVal = !priceDropPref;
    setPrefSaving(true);
    setPriceDropPref(nextVal);
    try {
      await notificationsApi.updatePreferences(user, { priceDrops: nextVal });
      setAdminAlert({
        type: 'info',
        text: nextVal ? 'Wishlist price-drop alerts enabled.' : 'Wishlist price-drop alerts muted.'
      });
    } catch {
      setPriceDropPref(!nextVal);
      setAdminAlert({ type: 'error', text: 'Unable to update notification preference.' });
    } finally {
      setPrefSaving(false);
    }
  };

  // Separate accessible saved listings from unavailable/restricted IDs without leaking restricted data
  const { displaySavedItems, unavailableSavedIds } = useMemo(() => {
    const visible = [];
    const unavailable = [];

    if (!IS_DEMO_MODE) {
      for (const entry of wishlistEntries) {
        if (!entry || entry.id == null) continue;
        if (entry.unavailable || entry.status === 'unavailable') {
          unavailable.push(String(entry.id));
          continue;
        }
        visible.push(entry);
      }
      return { displaySavedItems: visible, unavailableSavedIds: unavailable };
    }

    for (const rawEntry of savedIds) {
      const targetId = typeof rawEntry === 'object' ? rawEntry.id : rawEntry;
      const found = allListings.find((item) => String(item.id) === String(targetId));

      if (!found) {
        if (listingsStatus === 'succeeded') unavailable.push(String(targetId));
        continue;
      }

      const access = canViewListingDetails(found, user);
      if (!access.allowed) {
        unavailable.push(String(targetId));
        continue;
      }

      // Non-owners should not see pending/rejected items
      if ((found.status === 'pending' || found.status === 'rejected') && !isUserListingOwner(found, user)) {
        unavailable.push(String(targetId));
        continue;
      }

      visible.push(found);
    }

    return { displaySavedItems: visible, unavailableSavedIds: unavailable };
  }, [savedIds, wishlistEntries, allListings, listingsStatus, user]);

  const handlePruneUnavailable = async () => {
    if (!user?.id || unavailableSavedIds.length === 0) return;
    for (const deadId of unavailableSavedIds) {
      await dispatch(removeWishlistItem({ userId: user.id, listingId: deadId }));
    }
    setAdminAlert({
      type: 'info',
      text: 'Cleared unavailable listings from your saved list.'
    });
  };

  const handleToggleWishlist = async (e, item) => {
    if (e) e.stopPropagation();
    if (!user?.id || !item) return;
    if (pendingToggleIds.includes(String(item.id))) return;

    const res = await dispatch(toggleWishlistItem({ userId: user.id, listingId: item.id }));
    if (toggleWishlistItem.fulfilled.match(res)) {
      if (res.payload?.stale) return;
      setAdminAlert({
        type: 'info',
        text: res.payload.saved
          ? `Saved "${item.title}" to your wishlist.`
          : `Removed "${item.title}" from your saved items.`
      });
    } else {
      setAdminAlert({
        type: 'danger',
        text: getActionErrorMessage(res.payload, 'Unable to update saved items right now.')
      });
    }
  };

  const handleChatClick = (e, item) => {
    if (e) e.stopPropagation();
    if (!user) return;
    if (isUserListingOwner(item, user)) {
      setAdminAlert({
        type: 'info',
        text: 'This is your own listing!'
      });
      return;
    }
    Promise.resolve(openChatWithItem(item)).catch((err) => {
      setAdminAlert({
        type: 'warning',
        text: err?.message || 'Unable to open chat for this listing.'
      });
    });
  };

  const handleBuyClick = (e, item) => {
    if (e) e.stopPropagation();
    handleAddToCart(item);
  };

  const handleToggleSoldClick = async (e, item) => {
    if (e) e.stopPropagation();
    if (!canManageListing(user, item)) return;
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
      if (!IS_DEMO_MODE && user?.id) dispatch(fetchWishlist(user.id));
      addNotification?.({
        eventKey: `status_${item.id}_${nextStatus}_${Date.now()}`,
        title: nextStatus === 'sold' ? 'Listing marked as Sold' : 'Listing marked Available',
        desc: `"${item.title}" status updated.`,
        icon: nextStatus === 'sold' ? 'sell' : 'check_circle',
        listingId: item.id,
        linkTo: `/listing/${item.id}`
      });
      setAdminAlert({
        type: 'success',
        text: nextStatus === 'sold' ? `"${item.title}" marked as Sold.` : `"${item.title}" marked as Available.`
      });
    } else {
      if (!IS_DEMO_MODE && user?.id) dispatch(fetchWishlist(user.id));
      setAdminAlert({
        type: 'danger',
        text: getActionErrorMessage(res.payload, 'Unable to update listing status.')
      });
    }
  };

  const handleDeleteListingClick = async (e, item) => {
    if (e) e.stopPropagation();
    if (!canManageListing(user, item)) return;
    if (!window.confirm(`Delete '${item.title}'? This can't be undone.`)) return;
    const res = await dispatch(deleteListingAction({ id: item.id, currentUser: user, version: item.version }));
    if (deleteListingAction.fulfilled.match(res)) {
      if (!IS_DEMO_MODE && user?.id) dispatch(fetchWishlist(user.id));
      setAdminAlert({ type: 'success', text: 'Listing deleted' });
    } else {
      setAdminAlert({ type: 'danger', text: getActionErrorMessage(res.payload, 'Failed to delete listing.') });
    }
  };

  const selectedCategoryObj = categories.find((c) => c.id === listingForm.formData.category_id);
  const isBooksCategory = selectedCategoryObj?.name === 'Books & Notes' || selectedCategoryObj?.id === 'books-notes';
  const isLoading =
    (wishlistStatus === 'loading' || (IS_DEMO_MODE && listingsStatus === 'loading')) &&
    displaySavedItems.length === 0;
  useBlockingLoadingEffect(isLoading, 'saved');

  return (
    <div className="unimart-dashboard-wrap">
      <Navbar
        handleGoToLogin={() => {
          if (closeChat) closeChat();
          navigate('/login');
        }}
        searchQuery={navSearchQuery}
        setSearchQuery={setNavSearchQuery}
        categories={categories}
        selectedCategory="All"
        setSelectedCategory={(catId) => {
          navigate(catId === 'All' ? '/' : `/?category=${encodeURIComponent(catId)}`);
        }}
        visibleListings={visibleListings}
        onNavigateToListing={(target) => navigate(`/listing/${target.id}`, { state: { from: '/saved' } })}
        handleSellClick={listingForm.openSellModal}
        onSearchSubmit={(q) => navigate(q?.trim() ? `/?q=${encodeURIComponent(q.trim())}` : '/')}
        onSavedClick={() => navigate('/saved')}
        theme={theme}
        toggleTheme={toggleTheme}
        user={user}
        logout={logout}
        closeChat={closeChat}
        navigate={navigate}
        mobileNavActiveTab="saved"
      />

      <main id="main-content" tabIndex={-1} className="container-fluid px-lg-5 py-4 unimart-saved-main">
        <div className="unimart-saved-container">
          <ToastAlert toast={adminAlert} onClose={hideAdminAlert} />

          {/* Header Bar */}
          <div className="d-flex align-items-center justify-content-between flex-wrap gap-3 mb-4">
            <div>
              <Link to="/" className="unimart-back-link-btn text-decoration-none mb-3 d-inline-flex">
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_back</span>
                <span>Back to Marketplace</span>
              </Link>
              <div className="d-flex align-items-center gap-3 flex-wrap">
                <h1 className="h3 fw-bolder mb-0">Saved Listings</h1>
                <span className="badge rounded-pill bg-light text-muted border fs-6 fw-semibold" aria-live="polite">
                  {displaySavedItems.length} {displaySavedItems.length === 1 ? 'Item' : 'Items'}
                </span>
              </div>
              <p className="text-muted small mb-0 mt-1">
                Bookmarked campus items for {user?.name || 'your account'}. Availability and prices reflect live listing status.
              </p>
            </div>

            {user?.id && (
              <div className="form-check form-switch m-0">
                <input
                  className="form-check-input"
                  type="checkbox"
                  role="switch"
                  id="saved-price-drop-pref-toggle"
                  checked={priceDropPref}
                  disabled={prefSaving}
                  onChange={handleTogglePriceDropPref}
                />
                <label className="form-check-label small fw-semibold" htmlFor="saved-price-drop-pref-toggle">
                  Price-drop alerts
                </label>
              </div>
            )}
          </div>

          {/* Feedback banner when some previously saved listings were deleted or hidden */}
          {unavailableSavedIds.length > 0 && (
            <div className="unimart-saved-unavailable-banner d-flex align-items-center justify-content-between flex-wrap gap-2 mb-4" role="status">
              <div className="d-flex align-items-center gap-2 small">
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>info</span>
                <span>
                  {unavailableSavedIds.length} previously saved {unavailableSavedIds.length === 1 ? 'item is' : 'items are'} no longer publicly available and {unavailableSavedIds.length === 1 ? 'has' : 'have'} been hidden.
                </span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary rounded-pill px-3 fw-semibold"
                onClick={handlePruneUnavailable}
              >
                Clean up unavailable
              </button>
            </div>
          )}

          {isLoading ? (
            <div className="unimart-products-grid" aria-busy="true" aria-label="Loading saved listings">
              {Array.from({ length: 4 }).map((_, idx) => (
                <div key={idx} className="unimart-skeleton-card" aria-hidden="true">
                  <div className="unimart-skeleton-block unimart-skeleton-img" />
                  <div className="p-3 d-flex flex-column gap-2">
                    <div className="unimart-skeleton-block" style={{ height: '14px', width: '55%' }} />
                    <div className="unimart-skeleton-block" style={{ height: '18px', width: '85%' }} />
                    <div className="unimart-skeleton-block" style={{ height: '12px', width: '48%' }} />
                  </div>
                </div>
              ))}
            </div>
          ) : displaySavedItems.length === 0 ? (
            <div className="unimart-empty-state" id="saved-empty-state">
              <div className="unimart-empty-icon-box">
                <span className="material-symbols-outlined" style={{ fontSize: '38px', color: 'var(--unimart-maroon)' }}>
                  favorite_border
                </span>
              </div>
              <h2 className="h4 fw-bold mb-1">No Saved Items Yet</h2>
              <p className="text-muted small mb-3 text-center" style={{ maxWidth: '440px' }}>
                Tap the heart icon on any textbook, handmade craft, or lab kit to keep track of it here for later.
              </p>
              <Link to="/" className="unimart-sell-btn text-decoration-none px-4 py-2">
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>storefront</span>
                <span>Explore Marketplace</span>
              </Link>
            </div>
          ) : (
            <div className="unimart-products-grid" id="saved-listings-grid">
              {displaySavedItems.map((item) => (
                <ListingCard
                  key={item.id}
                  item={item}
                  user={user}
                  catalogTab="saved"
                  photoIndex={cardPhotoIndex[item.id] || 0}
                  onPrevPhoto={(e, itemId, totalPhotos) => {
                    if (e) e.stopPropagation();
                    setCardPhotoIndex((prev) => ({
                      ...prev,
                      [itemId]: ((prev[itemId] || 0) - 1 + totalPhotos) % totalPhotos
                    }));
                  }}
                  onNextPhoto={(e, itemId, totalPhotos) => {
                    if (e) e.stopPropagation();
                    setCardPhotoIndex((prev) => ({
                      ...prev,
                      [itemId]: ((prev[itemId] || 0) + 1) % totalPhotos
                    }));
                  }}
                  onSelectPhoto={(id, idx) => setCardPhotoIndex((prev) => ({ ...prev, [id]: idx }))}
                  onWishlistClick={handleToggleWishlist}
                  onChatClick={handleChatClick}
                  onBuyClick={handleBuyClick}
                  onEditListingClick={listingForm.handleEditListingClick}
                  onDeleteListingClick={handleDeleteListingClick}
                  onToggleSoldClick={handleToggleSoldClick}
                  onOpenListing={(target) =>
                    navigate(`/listing/${target.id}`, {
                      state: { from: '/saved', backgroundLocation: location }
                    })
                  }
                />
              ))}
            </div>
          )}

          {/* Saved Marketplace Searches Section */}
          {user?.id && (
            <section className="mt-5 pt-4 border-top" id="saved-searches-section" aria-labelledby="saved-searches-heading">
              <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3">
                <div>
                  <h2 id="saved-searches-heading" className="h5 fw-bold mb-1">
                    Saved Searches ({savedSearches.length}/20)
                  </h2>
                  <p className="text-muted small mb-0">
                    Reopen your saved marketplace search queries and filter configurations anytime.
                  </p>
                </div>
              </div>

              {savedSearchesLoading ? (
                <div className="small text-muted py-2">Loading saved searches...</div>
              ) : savedSearches.length === 0 ? (
                <div className="p-4 rounded-4 border bg-body-tertiary text-center small text-muted">
                  No saved searches yet. Apply filters or a keyword on the marketplace and click <strong>Save Search</strong>.
                </div>
              ) : (
                <div className="row g-3">
                  {savedSearches.map((ss) => {
                    const f = ss.filters || {};
                    const summaryParts = [];
                    if (f.q) summaryParts.push(`"${f.q}"`);
                    if (f.categoryId && f.categoryId !== 'All') summaryParts.push(f.categoryId);
                    if (f.minPrice != null || f.maxPrice != null) {
                      summaryParts.push(`₹${f.minPrice ?? 0}–₹${f.maxPrice ?? '∞'}`);
                    }
                    if (Array.isArray(f.conditions) && f.conditions.length > 0) {
                      summaryParts.push(f.conditions.join(', '));
                    }
                    if (f.meetupSpot) summaryParts.push(f.meetupSpot);
                    if (f.sort && f.sort !== 'default') summaryParts.push(`Sort: ${f.sort}`);

                    const handleOpenSearch = () => {
                      const params = serializeBrowseParams({
                        q: f.q || '',
                        category: f.categoryId || 'All',
                        minPrice: f.minPrice != null ? String(f.minPrice) : '',
                        maxPrice: f.maxPrice != null ? String(f.maxPrice) : '',
                        conditions: Array.isArray(f.conditions) ? f.conditions : [],
                        meetupSpot: f.meetupSpot || '',
                        sort: f.sort || 'default'
                      });
                      const qs = params.toString();
                      navigate(qs ? `/?${qs}` : '/');
                    };

                    return (
                      <div key={ss.id} className="col-12 col-md-6">
                        <div className="p-3 rounded-4 border bg-body-tertiary h-100 d-flex flex-column justify-content-between gap-2">
                          <div>
                            {renamingId === ss.id ? (
                              <form
                                className="d-flex gap-2 mb-1"
                                onSubmit={async (e) => {
                                  e.preventDefault();
                                  const clean = renameDraft.trim();
                                  if (!clean) return;
                                  try {
                                    const res = await savedSearchesApi.renameSavedSearch(user, ss.id, clean);
                                    setSavedSearches((prev) =>
                                      prev.map((x) => (x.id === ss.id ? (res.savedSearch || { ...x, name: clean }) : x))
                                    );
                                    setRenamingId(null);
                                  } catch (err) {
                                    setAdminAlert({ type: 'error', text: err?.message || 'Unable to rename search.' });
                                  }
                                }}
                              >
                                <input
                                  type="text"
                                  className="form-control form-control-sm rounded-pill"
                                  maxLength={80}
                                  value={renameDraft}
                                  onChange={(e) => setRenameDraft(e.target.value)}
                                />
                                <button type="submit" className="btn btn-sm btn-danger rounded-pill px-3">Save</button>
                                <button type="button" className="btn btn-sm btn-outline-secondary rounded-pill" onClick={() => setRenamingId(null)}>Cancel</button>
                              </form>
                            ) : (
                              <div className="fw-bold small mb-1">{ss.name}</div>
                            )}
                            <div className="small text-muted">
                              {summaryParts.length > 0 ? summaryParts.join(' · ') : 'Custom marketplace view'}
                            </div>
                          </div>

                          <div className="d-flex align-items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              className="btn btn-sm btn-danger rounded-pill px-3 fw-semibold"
                              onClick={handleOpenSearch}
                            >
                              Open Search
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                              onClick={() => {
                                setRenamingId(ss.id);
                                setRenameDraft(ss.name || '');
                              }}
                            >
                              Rename
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger rounded-pill px-3"
                              onClick={async () => {
                                try {
                                  await savedSearchesApi.deleteSavedSearch(user, ss.id);
                                  setSavedSearches((prev) => prev.filter((x) => x.id !== ss.id));
                                } catch (err) {
                                  setAdminAlert({ type: 'error', text: err?.message || 'Unable to delete search.' });
                                }
                              }}
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      </main>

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
    </div>
  );
}
