import React, { useState, useEffect, useMemo, useCallback, lazy, Suspense } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useSelector, useDispatch } from 'react-redux';
import { useTheme } from './context/themeContextState.js';
import { useAuth } from './context/authContextState.js';
import { useChat } from './context/chatContextState.js';
import { useCart } from './context/cartContextState.js';
import { canManageListing } from './lib/permissions.js';
import { IS_DEMO_MODE } from './lib/demoMode.js';
import { categories } from './lib/categories.js';
import {
  fetchListings,
  updateListing as updateListingAction,
  deleteListing as deleteListingAction
} from './store/slices/listingsSlice.js';
import {
  selectAllListings,
  selectListingsStatus,
  selectListingsError,
  selectVisibleListings,
  selectMyListings,
  selectWishlistItems,
  selectWishlistStatus
} from './store/selectors.js';
import { toggleWishlistItem } from './store/slices/wishlistSlice.js';
import { savePendingAuthIntent, consumePendingAuthIntent } from './lib/pendingAuthIntent.js';
import { useListingForm } from './hooks/useListingForm.js';
import ToastAlert from './components/ToastAlert.jsx';

import {
  resolveCategoryId,
  isUserListingOwner,
  formatListingPrice,
  hasValidListingPrice
} from './lib/constants.js';
import {
  parseBrowseParams,
  serializeBrowseParams,
  filterListings,
  sortListings,
  getAvailableConditions,
  getAvailableMeetupSpots
} from './lib/listingUtils.js';

import Navbar from './components/Navbar.jsx';
import CategoryBar from './components/CategoryBar.jsx';
import SpotlightCard from './components/SpotlightCard.jsx';
import ListingGrid from './components/ListingGrid.jsx';
import CampusInfoModal from './components/CampusInfoModal.jsx';
import FloatingChatButton from './components/chat/FloatingChatButton.jsx';
import './Dashboard.css';

const SellListingModal = lazy(() => import('./components/SellListingModal/SellListingModal.jsx'));
const ChatModal = lazy(() => import('./components/chat/ChatModal.jsx'));

const CATEGORY_DEFS = [
  { key: 'All', name: 'All Categories', icon: 'apps' },
  ...categories.map((c) => ({
    key: c.id,
    name: c.name,
    icon: c.icon
  }))
];

export default function Dashboard({ onGoToLogin }) {
  const { theme, toggleTheme } = useTheme();
  const { user, logout } = useAuth() || {};
  const dispatch = useDispatch();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { openChatWithItem, closeChat, isOpen: isChatOpen, isMinimized: isChatMinimized } = useChat();
  const {
    adminAlert,
    setAdminAlert,
    hideAdminAlert,
    handleAddToCart,
    addNotification
  } = useCart();

  const [cardPhotoIndex, setCardPhotoIndex] = useState({});
  const [infoTopic, setInfoTopic] = useState(null);
  const [hasLoadedChat, setHasLoadedChat] = useState(false);

  if (isChatOpen && !isChatMinimized && !hasLoadedChat) {
    setHasLoadedChat(true);
  }

  const browseState = useMemo(
    () => parseBrowseParams(searchParams.toString()),
    [searchParams]
  );

  const selectedCategory = browseState.category;
  const minPrice = browseState.minPrice;
  const maxPrice = browseState.maxPrice;
  const selectedConditions = browseState.conditions;
  const meetupSpot = browseState.meetupSpot;
  const sortBy = browseState.sort;
  const currentPage = browseState.page;
  const catalogTab = user && browseState.tab === 'my' ? 'my' : 'all';

  // Preserve in-progress spaces while typing; sync URL param q trimmed only when external URL navigation changes q
  const [searchQuery, setLocalSearchQuery] = useState(() => browseState.q);
  const [prevUrlQ, setPrevUrlQ] = useState(() => browseState.q);
  if (browseState.q !== prevUrlQ) {
    setPrevUrlQ(browseState.q);
    setLocalSearchQuery(browseState.q);
  }

  useEffect(() => {
    const activeCat = categories.find((c) => c.id === selectedCategory);
    if (searchQuery.trim()) {
      document.title = `Search "${searchQuery.trim()}" | UNIMART`;
    } else if (activeCat) {
      document.title = `${activeCat.name} | UNIMART`;
    } else {
      document.title = 'UNIMART | College Campus Marketplace';
    }
  }, [selectedCategory, searchQuery]);

  const updateBrowseState = useCallback(
    (patch, { resetPage = true, replace = false } = {}) => {
      setSearchParams(
        (prevParams) => {
          const current = parseBrowseParams(prevParams.toString());
          const merged = {
            ...current,
            ...patch,
            page: resetPage ? 1 : (patch.page ?? current.page)
          };
          return serializeBrowseParams(merged);
        },
        { replace }
      );
    },
    [setSearchParams]
  );

  const setSelectedCategory = useCallback(
    (category) => updateBrowseState({ category }, { resetPage: true }),
    [updateBrowseState]
  );

  const setSearchQuery = useCallback(
    (q) => {
      const nextVal = typeof q === 'string' ? q : '';
      setLocalSearchQuery(nextVal);
      const trimmed = nextVal.trim();
      setPrevUrlQ(trimmed);
      updateBrowseState({ q: trimmed }, { resetPage: true, replace: true });
    },
    [updateBrowseState]
  );

  const setCatalogTab = useCallback(
    (tab) => updateBrowseState({ tab }, { resetPage: true }),
    [updateBrowseState]
  );

  const handleApplyFilters = useCallback(
    (nextFilters) => {
      updateBrowseState(
        {
          category: nextFilters.category,
          minPrice: nextFilters.minPrice,
          maxPrice: nextFilters.maxPrice,
          conditions: nextFilters.conditions,
          meetupSpot: nextFilters.meetupSpot
        },
        { resetPage: true }
      );
    },
    [updateBrowseState]
  );

  const handleResetAllFilters = useCallback(() => {
    setLocalSearchQuery('');
    setPrevUrlQ('');
    updateBrowseState(
      {
        category: 'All',
        q: '',
        minPrice: '',
        maxPrice: '',
        conditions: [],
        meetupSpot: ''
      },
      { resetPage: true }
    );
  }, [updateBrowseState]);

  const handleSortChange = useCallback(
    (nextSort) => updateBrowseState({ sort: nextSort }, { resetPage: true }),
    [updateBrowseState]
  );

  const handlePageChange = useCallback(
    (nextPage) => updateBrowseState({ page: nextPage }, { resetPage: false }),
    [updateBrowseState]
  );

  const handleSearchSubmit = useCallback(() => {
    const catalogEl = document.querySelector('.unimart-subnav') || document.querySelector('.unimart-hero-grid');
    if (catalogEl) {
      catalogEl.scrollIntoView({ behavior: 'smooth' });
    }
  }, []);

  // Listings & wishlist from Redux store using centralized memoized selectors
  const visibleListings = useSelector(selectVisibleListings(user));
  const myListings = useSelector(selectMyListings(user?.id));
  const rawListings = useSelector(selectAllListings);
  const listingsStatus = useSelector(selectListingsStatus);
  const listingsError = useSelector(selectListingsError);
  const wishlistIds = useSelector(selectWishlistItems);
  const wishlistStatus = useSelector(selectWishlistStatus);

  // Form management via custom hook
  const listingForm = useListingForm({
    user,
    productList: rawListings,
    dispatch,
    setAdminAlert,
    onNotify: addNotification
  });

  const redirectGuestToLogin = useCallback(
    (action = null, targetPath = `${location.pathname}${location.search}`) => {
      if (closeChat) closeChat();
      savePendingAuthIntent({ returnTo: targetPath, action });
      navigate('/login', { state: { from: targetPath } });
    },
    [closeChat, location.pathname, location.search, navigate]
  );

  const handleSellClickWithAuth = useCallback(() => {
    if (!user) {
      redirectGuestToLogin({ type: 'open_sell' }, '/');
      return false;
    }
    if (!IS_DEMO_MODE) {
      setAdminAlert({
        type: 'info',
        text: 'Listing creation requires M4 MySQL backend persistence. Switch to Demo Mode (--mode demo) to preview selling workflows.'
      });
      return false;
    }
    return listingForm.openSellModal();
  }, [user, redirectGuestToLogin, listingForm, setAdminAlert]);

  const handleGoToLogin = useCallback(() => {
    if (closeChat) closeChat();
    if (onGoToLogin) onGoToLogin();
  }, [closeChat, onGoToLogin]);

  const handleOpenListing = useCallback(
    (item) => {
      if (!item) return;
      try {
        sessionStorage.setItem('unimart_restore_scroll_y', String(window.scrollY || 0));
      } catch {
        // ignore storage errors
      }
      navigate(`/listing/${item.id}`, {
        state: { from: `${location.pathname}${location.search}` }
      });
    },
    [navigate, location.pathname, location.search]
  );

  // Restore browsing scroll position when returning from a product details page
  useEffect(() => {
    if (listingsStatus !== 'succeeded') return;
    try {
      const savedY = sessionStorage.getItem('unimart_restore_scroll_y');
      if (savedY !== null) {
        sessionStorage.removeItem('unimart_restore_scroll_y');
        const y = Number(savedY);
        if (Number.isFinite(y) && y > 0) {
          requestAnimationFrame(() => {
            window.scrollTo({ top: y, behavior: 'auto' });
          });
        }
      }
    } catch {
      // ignore storage errors
    }
  }, [listingsStatus]);

  // Fetch listings on mount and user change
  useEffect(() => {
    dispatch(fetchListings({ currentUser: user }));
  }, [dispatch, user]);

  // Replay deferred guest action once after authentication and catalog/wishlist hydration
  useEffect(() => {
    if (!user || listingsStatus !== 'succeeded') return;
    if (wishlistStatus !== 'succeeded' && wishlistStatus !== 'failed') return;

    const intent = consumePendingAuthIntent();
    if (!intent?.action) return;

    const { type, listingId } = intent.action;
    if (type === 'open_sell') {
      listingForm.openSellModal();
      return;
    }
    if (!listingId) return;

    const target = rawListings.find((l) => String(l.id) === String(listingId));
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
          text: 'This is your own listing! You can manage it under "My Listings".'
        });
      } else {
        openChatWithItem(target);
      }
    }
  }, [
    user,
    listingsStatus,
    wishlistStatus,
    rawListings,
    wishlistIds,
    dispatch,
    handleAddToCart,
    openChatWithItem,
    listingForm,
    setAdminAlert
  ]);

  // Listen for access denied redirect from /admin route
  useEffect(() => {
    if (location.state?.accessDeniedToast) {
      setAdminAlert({
        type: 'danger',
        text: location.state.accessDeniedToast
      });
      window.history.replaceState({}, document.title);
    }
  }, [location.state, setAdminAlert]);

  // Photo carousel navigation on individual cards
  const handlePrevPhoto = useCallback((e, itemId, totalPhotos) => {
    if (e) e.stopPropagation();
    setCardPhotoIndex((prev) => ({
      ...prev,
      [itemId]: ((prev[itemId] || 0) - 1 + totalPhotos) % totalPhotos
    }));
  }, []);

  const handleNextPhoto = useCallback((e, itemId, totalPhotos) => {
    if (e) e.stopPropagation();
    setCardPhotoIndex((prev) => ({
      ...prev,
      [itemId]: ((prev[itemId] || 0) + 1) % totalPhotos
    }));
  }, []);

  // Active pool of products scoped by catalog tab ('all' vs 'my')
  const activeScopedProducts = useMemo(
    () => (catalogTab === 'my' && user ? myListings : visibleListings),
    [catalogTab, user, myListings, visibleListings]
  );
  const myListingsCount = myListings.length;

  const { pendingCount, categoryCounts } = useMemo(() => {
    let pending = 0;
    const counts = new Map();
    for (const cat of categories) {
      counts.set(cat.id, 0);
    }

    for (const item of activeScopedProducts) {
      if (item.status === 'pending') pending += 1;
      const itemCatId = resolveCategoryId(item);
      if (itemCatId && counts.has(itemCatId)) {
        counts.set(itemCatId, counts.get(itemCatId) + 1);
      } else {
        const matchedCat = categories.find(
          (c) => item.category === c.id || item.category === c.name
        );
        if (matchedCat) {
          counts.set(matchedCat.id, (counts.get(matchedCat.id) || 0) + 1);
        }
      }
    }

    return { pendingCount: pending, categoryCounts: counts };
  }, [activeScopedProducts]);

  const availableConditions = useMemo(
    () => getAvailableConditions(activeScopedProducts),
    [activeScopedProducts]
  );

  const availableMeetupSpots = useMemo(
    () => getAvailableMeetupSpots(activeScopedProducts),
    [activeScopedProducts]
  );

  const getCategoryCount = useCallback(
    (key) => {
      if (key === 'All') return `${activeScopedProducts.length} items`;
      if (key === 'Pending') return `${pendingCount} items`;
      return `${categoryCounts.get(key) || 0} items`;
    },
    [activeScopedProducts.length, pendingCount, categoryCounts]
  );

  const spotlightPrices = useMemo(() => {
    const getMinForCat = (catId) => {
      const prices = activeScopedProducts
        .filter((item) => item.status !== 'sold' && resolveCategoryId(item) === catId && hasValidListingPrice(item.price))
        .map((item) => Number(item.price));
      if (prices.length === 0) return null;
      return Math.min(...prices);
    };
    return {
      books: getMinForCat('books-notes'),
      art: getMinForCat('handmade-art'),
      lab: getMinForCat('lab-engineering-gear')
    };
  }, [activeScopedProducts]);

  // Dynamic filtering & deterministic sorting over complete visible pool before pagination
  const filteredProducts = useMemo(() => {
    const filtered = filterListings(activeScopedProducts, {
      category: selectedCategory,
      searchQuery,
      minPrice,
      maxPrice,
      conditions: selectedConditions,
      meetupSpot
    });
    return sortListings(filtered, sortBy);
  }, [
    activeScopedProducts,
    selectedCategory,
    searchQuery,
    minPrice,
    maxPrice,
    selectedConditions,
    meetupSpot,
    sortBy
  ]);

  const handleDeleteListingClick = useCallback(
    async (e, item) => {
      if (e) e.stopPropagation();
      if (!canManageListing(user, item)) return;

      const confirmed = window.confirm(`Delete '${item.title}'? This can't be undone.`);
      if (!confirmed) return;

      const res = await dispatch(deleteListingAction({ id: item.id, currentUser: user }));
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
      } else {
        setAdminAlert({
          type: 'danger',
          text: res.payload || 'Failed to delete listing. Please try again.'
        });
      }
    },
    [user, dispatch, addNotification, setAdminAlert]
  );

  const handleToggleSoldClick = useCallback(
    async (e, item) => {
      if (e) e.stopPropagation();
      if (!canManageListing(user, item)) return;
      const nextStatus = item.status === 'sold' ? 'approved' : 'sold';
      const res = await dispatch(
        updateListingAction({
          id: item.id,
          updates: { status: nextStatus },
          currentUser: user
        })
      );
      if (updateListingAction.fulfilled.match(res)) {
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
        setAdminAlert({
          type: 'danger',
          text: res.payload || 'Unable to update listing status.'
        });
      }
    },
    [user, dispatch, addNotification, setAdminAlert]
  );

  const handleWishlistClick = useCallback(
    async (e, item) => {
      if (e) e.stopPropagation();
      if (!user) {
        redirectGuestToLogin({ type: 'save', listingId: item?.id });
        return;
      }
      if (!item) return;

      const actionResult = await dispatch(toggleWishlistItem({ userId: user.id, listingId: item.id }));
      if (toggleWishlistItem.fulfilled.match(actionResult)) {
        const saved = actionResult.payload?.saved;
        setAdminAlert({
          type: saved ? 'success' : 'info',
          text: saved ? `Saved "${item.title}" to your wishlist.` : `Removed "${item.title}" from Saved Items.`
        });
      } else {
        setAdminAlert({
          type: 'danger',
          text: actionResult.payload || 'Unable to update saved items right now.'
        });
      }
    },
    [user, redirectGuestToLogin, dispatch, setAdminAlert]
  );

  const handleChatClick = useCallback(
    (e, item) => {
      if (e) e.stopPropagation();
      if (!item) return;
      if (!user) {
        redirectGuestToLogin({ type: 'open_chat', listingId: item.id });
        return;
      }
      if (!IS_DEMO_MODE) {
        setAdminAlert({
          type: 'info',
          text: 'Persistent cross-user messaging is scheduled for M5–M6. Switch to Demo Mode (--mode demo) to preview local chat threads.'
        });
        return;
      }
      if (isUserListingOwner(item, user)) {
        setAdminAlert({
          type: 'info',
          text: 'This is your own listing! You can manage it under "My Listings".'
        });
        return;
      }
      openChatWithItem(item);
    },
    [user, redirectGuestToLogin, setAdminAlert, openChatWithItem]
  );

  const handleBuyClick = useCallback(
    (e, item) => {
      if (e) e.stopPropagation();
      if (!item) return;
      if (!user) {
        redirectGuestToLogin({ type: 'add_to_cart', listingId: item.id });
        return;
      }
      handleAddToCart(item);
    },
    [user, redirectGuestToLogin, handleAddToCart]
  );

  const handleSavedClick = useCallback(() => {
    if (!user) {
      redirectGuestToLogin(null, '/saved');
      return;
    }
    navigate('/saved');
  }, [user, redirectGuestToLogin, navigate]);

  const selectedCategoryObj = categories.find((c) => c.id === listingForm.formData.category_id);
  const isBooksCategory = selectedCategoryObj?.name === 'Books & Notes' || selectedCategoryObj?.id === 'books-notes';

  return (
    <div className="unimart-dashboard-wrap">
      {/* Top Navbar */}
      <Navbar
        handleGoToLogin={handleGoToLogin}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        categories={categories}
        selectedCategory={selectedCategory}
        setSelectedCategory={setSelectedCategory}
        visibleListings={activeScopedProducts}
        onNavigateToListing={handleOpenListing}
        handleSellClick={handleSellClickWithAuth}
        onSearchSubmit={handleSearchSubmit}
        onSavedClick={handleSavedClick}
        catalogTab={catalogTab}
        setCatalogTab={setCatalogTab}
        theme={theme}
        toggleTheme={toggleTheme}
        user={user}
        logout={logout}
        closeChat={closeChat}
        navigate={navigate}
      />

      {/* Subnav & Mobile Search */}
      <CategoryBar
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        categoryDefs={CATEGORY_DEFS}
        selectedCategory={selectedCategory}
        setSelectedCategory={setSelectedCategory}
        getCategoryCount={getCategoryCount}
        pendingCount={pendingCount}
        visibleListings={activeScopedProducts}
        onNavigateToListing={handleOpenListing}
        onSearchSubmit={handleSearchSubmit}
      />

      {/* Main Dashboard Body */}
      <main id="main-content" tabIndex={-1} className="container-fluid px-lg-5 py-4">
        {/* Welcome Banner */}
        <div className="d-flex justify-content-between align-items-end mb-4 flex-wrap gap-2">
          <div>
            <div className="d-inline-flex align-items-center gap-1 text-muted small fw-semibold mb-1">
              <span className="material-symbols-outlined" style={{ fontSize: '16px', color: 'var(--unimart-maroon)' }}>verified</span>
              <span>Chitkara Campus Student Exchange</span>
            </div>
            <h1 className="fw-bolder mb-1 fs-2" style={{ letterSpacing: '-0.025em' }}>
              {user ? `Hi ${user.name ? user.name.split(' ')[0] : 'there'}!` : 'Hi Guest!'} What are you looking for today?
            </h1>
            <p className="text-muted mb-0">
              Explore pre-owned textbooks, handmade crafts, campus tech tools, and student-crafted products.
            </p>
          </div>
          <div className="d-flex align-items-center gap-2">
            <span className="badge bg-light text-dark border px-3 py-2 rounded-pill fw-semibold">
              Verified Campus Exchange
            </span>
          </div>
        </div>

        {/* Hero Spotlight Cards */}
        <div className="unimart-hero-grid">
          <SpotlightCard
            colorClass="card-lime-yellow"
            categoryKey="books-notes"
            icon="menu_book"
            tagName="Books & Notes"
            serifTitle="Pre-owned books"
            subtitle={
              spotlightPrices.books !== null
                ? `Course textbooks & verified notes from ${formatListingPrice(spotlightPrices.books)}`
                : 'Course textbooks & verified student notes across departments'
            }
            collectionLabel="Academic Collection"
            artIcon="📚"
            selectedCategory={selectedCategory}
            onSelectCategory={setSelectedCategory}
          />

          <SpotlightCard
            colorClass="card-soft-pink"
            categoryKey="handmade-art"
            icon="palette"
            tagName="Handmade & Art"
            serifTitle="Best of student art"
            subtitle={
              spotlightPrices.art !== null
                ? `Canvases, Posters, Crochet & Tote bags from ${formatListingPrice(spotlightPrices.art)}`
                : 'Canvases, Posters, Crochet & Student-crafted pieces'
            }
            collectionLabel="Art Collections"
            artIcon="🎨"
            selectedCategory={selectedCategory}
            onSelectCategory={setSelectedCategory}
          />

          <SpotlightCard
            colorClass="card-sky-blue"
            categoryKey="lab-engineering-gear"
            icon="precision_manufacturing"
            tagName="Lab & Engineering"
            serifTitle="Tech & Engineering tools"
            subtitle={
              spotlightPrices.lab !== null
                ? `Calculators, robotics kits & lab gear from ${formatListingPrice(spotlightPrices.lab)}`
                : 'Calculators, robotics kits & verified lab equipment'
            }
            collectionLabel="Lab & Tech Collection"
            artIcon="⚙️"
            selectedCategory={selectedCategory}
            onSelectCategory={setSelectedCategory}
          />
        </div>

        {/* Admin Toast Alert */}
        <ToastAlert toast={adminAlert} onClose={hideAdminAlert} />

        {/* Catalog & Product Grid */}
        <ListingGrid
          filteredProducts={filteredProducts}
          totalAvailableCount={activeScopedProducts.length}
          listingsStatus={listingsStatus}
          listingsError={listingsError}
          onRetryLoad={() => dispatch(fetchListings({ currentUser: user }))}
          catalogTab={catalogTab}
          setCatalogTab={setCatalogTab}
          myListingsCount={myListingsCount}
          selectedCategory={selectedCategory}
          setSelectedCategory={setSelectedCategory}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          minPrice={minPrice}
          maxPrice={maxPrice}
          selectedConditions={selectedConditions}
          meetupSpot={meetupSpot}
          sortBy={sortBy}
          onSortChange={handleSortChange}
          availableConditions={availableConditions}
          availableMeetupSpots={availableMeetupSpots}
          onApplyFilters={handleApplyFilters}
          onResetAllFilters={handleResetAllFilters}
          onClearPriceFilter={() => updateBrowseState({ minPrice: '', maxPrice: '' }, { resetPage: true })}
          onRemoveConditionFilter={(cond) =>
            updateBrowseState(
              { conditions: selectedConditions.filter((c) => c !== cond) },
              { resetPage: true }
            )
          }
          onClearMeetupSpot={() => updateBrowseState({ meetupSpot: '' }, { resetPage: true })}
          currentPage={currentPage}
          onPageChange={handlePageChange}
          categories={categories}
          user={user}
          handleGoToLogin={handleGoToLogin}
          handleSellClick={handleSellClickWithAuth}
          cardPhotoIndex={cardPhotoIndex}
          handlePrevPhoto={handlePrevPhoto}
          handleNextPhoto={handleNextPhoto}
          setCardPhotoIndex={setCardPhotoIndex}
          handleWishlistClick={handleWishlistClick}
          handleChatClick={handleChatClick}
          handleBuyClick={handleBuyClick}
          handleEditListingClick={listingForm.handleEditListingClick}
          handleDeleteListingClick={handleDeleteListingClick}
          onToggleSoldClick={handleToggleSoldClick}
          onOpenListing={handleOpenListing}
        />

        {/* Sell CTA Banner */}
        <div className="rounded-4 p-4 p-lg-5 mb-5 text-white position-relative overflow-hidden" style={{ background: 'linear-gradient(135deg, var(--unimart-maroon) 0%, var(--unimart-maroon-dark) 100%)' }}>
          <div className="row align-items-center">
            <div className="col-12 col-lg-8">
              <span className="badge bg-white text-dark mb-2 px-3 py-1 fw-bold rounded-pill">
                Earn Extra Cash on Campus • Direct UPI / Cash 💸
              </span>
              <h2 className="fw-bold mb-2">Have Finished Textbooks or Create Handmade Crafts?</h2>
              <p className="mb-4 text-white-50" style={{ maxWidth: '640px' }}>
                Listing an item takes under 120 seconds. Connect directly with students from Chitkara for safe on-campus meetups at the library or square 1.
              </p>
              <button 
                type="button" 
                className="btn btn-light rounded-pill px-4 py-2 fw-bold text-dark d-inline-flex align-items-center gap-2"
                onClick={handleSellClickWithAuth}
              >
                <span className="material-symbols-outlined">add_circle</span>
                <span>Sell on Campus</span>
              </button>
            </div>
            <div className="col-12 col-lg-4 text-center mt-4 mt-lg-0">
              <span style={{ fontSize: '6.5rem', opacity: '0.9' }}>✨🎓</span>
            </div>
          </div>
        </div>
      </main>

      {/* Sell Item Modal */}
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
            handleAddSamplePhoto={listingForm.handleAddSamplePhoto}
            handleMovePhoto={listingForm.handleMovePhoto}
            handleRemovePhoto={listingForm.handleRemovePhoto}
            handlePublishListing={listingForm.handlePublishListing}
            isSubmitting={listingForm.isSubmitting}
            submitError={listingForm.submitError}
          />
        </Suspense>
      )}

      {/* Footer */}
      <footer className="unimart-dash-footer">
        <div className="container-fluid d-flex flex-column flex-md-row justify-content-between align-items-center gap-3">
          <div>
            <span className="fw-bold">UNIMART</span> — The Peer-to-Peer College E-Commerce Platform.
          </div>
          <div className="d-flex flex-wrap justify-content-center gap-3 gap-md-4">
            <button type="button" className="btn btn-link p-0 text-muted small text-decoration-none" onClick={handleGoToLogin}>
              View Onboarding / Login
            </button>
            <button
              type="button"
              className="btn btn-link p-0 text-muted small text-decoration-none"
              onClick={() => setInfoTopic('safety')}
            >
              Campus Meetup Safety
            </button>
            <button
              type="button"
              className="btn btn-link p-0 text-muted small text-decoration-none"
              onClick={() => setInfoTopic('makers')}
            >
              Student Maker Guidelines
            </button>
          </div>
        </div>
      </footer>

      <CampusInfoModal topic={infoTopic} onClose={() => setInfoTopic(null)} />

      {/* Real-time Campus Marketplace Chat */}
      {hasLoadedChat && (
        <Suspense fallback={null}>
          <ChatModal />
        </Suspense>
      )}
      {/* Hide FloatingChatButton while Sell modal is open so it doesn't obstruct or show above backdrop */}
      {!listingForm.isSellModalOpen && <FloatingChatButton />}
    </div>
  );
}
