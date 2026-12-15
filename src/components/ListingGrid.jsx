import React, { memo, useCallback, useMemo, useState } from 'react';
import ListingCard from './ListingCard.jsx';
import Pagination from './Pagination.jsx';
import MarketplaceFilters from './MarketplaceFilters.jsx';
import SortControl from './SortControl.jsx';
import AppliedFilterChips from './AppliedFilterChips.jsx';
import SellerInsightsPanel from './SellerInsightsPanel.jsx';
import { savedSearchesApi } from '../api/savedSearchesApi.js';

const PAGE_SIZE = 25;

const ListingGrid = memo(function ListingGrid({
  filteredProducts,
  totalAvailableCount = 0,
  listingsStatus = 'succeeded',
  listingsError = null,
  onRetryLoad,
  catalogTab,
  setCatalogTab,
  myListingsCount,
  selectedCategory,
  setSelectedCategory,
  searchQuery,
  setSearchQuery,
  minPrice = '',
  maxPrice = '',
  selectedConditions = [],
  meetupSpot = '',
  sellerId = '',
  sortBy = 'default',
  onSortChange,
  availableConditions = [],
  availableMeetupSpots = [],
  onApplyFilters,
  onResetAllFilters,
  onClearPriceFilter,
  onRemoveConditionFilter,
  onClearMeetupSpot,
  onClearSeller,
  onNotify,
  currentPage = 1,
  onPageChange,
  serverPagination = null,
  categories,
  user,
  handleGoToLogin,
  handleSellClick,
  cardPhotoIndex,
  handlePrevPhoto,
  handleNextPhoto,
  setCardPhotoIndex,
  handleWishlistClick,
  handleChatClick,
  handleBuyClick,
  handleEditListingClick,
  handleDeleteListingClick,
  onToggleSoldClick,
  onOpenListing
}) {
  const effectivePageSize = serverPagination?.pageSize || PAGE_SIZE;
  const totalDisplayCount = serverPagination ? Number(serverPagination.total || 0) : filteredProducts.length;
  const activePage = serverPagination
    ? Math.max(1, Number(serverPagination.page || currentPage))
    : Math.min(Math.max(1, currentPage), Math.max(1, Math.ceil(filteredProducts.length / effectivePageSize)));
  const paginatedProducts = useMemo(() => {
    if (serverPagination) {
      return filteredProducts;
    }
    const startIndex = (activePage - 1) * effectivePageSize;
    return filteredProducts.slice(startIndex, startIndex + effectivePageSize);
  }, [filteredProducts, activePage, effectivePageSize, serverPagination]);

  const handleSelectPhoto = useCallback(
    (id, idx) => setCardPhotoIndex((prev) => ({ ...prev, [id]: idx })),
    [setCardPhotoIndex]
  );

  const activeFilterCount =
    (selectedCategory !== 'All' ? 1 : 0) +
    (minPrice !== '' || maxPrice !== '' ? 1 : 0) +
    (Array.isArray(selectedConditions) && selectedConditions.length > 0 ? 1 : 0) +
    (meetupSpot ? 1 : 0);

  const hasAnyActiveQueryOrFilter =
    activeFilterCount > 0 || searchQuery.trim() !== '';

  const canSaveSearch =
    Boolean(user?.id) &&
    catalogTab === 'all' &&
    (hasAnyActiveQueryOrFilter || (sortBy && sortBy !== 'default' && sortBy !== 'newest'));

  const [isSaveSearchOpen, setIsSaveSearchOpen] = useState(false);
  const [saveSearchName, setSaveSearchName] = useState('');
  const [savingSearch, setSavingSearch] = useState(false);

  const handleSaveCurrentSearch = async (e) => {
    e.preventDefault();
    if (!user?.id || savingSearch) return;
    setSavingSearch(true);
    try {
      const res = await savedSearchesApi.createSavedSearch(user, {
        name: saveSearchName.trim(),
        q: searchQuery.trim(),
        categoryId: selectedCategory,
        conditions: selectedConditions,
        minPrice,
        maxPrice,
        meetupSpot,
        sort: sortBy
      });
      setIsSaveSearchOpen(false);
      setSaveSearchName('');
      onNotify?.({ type: 'success', text: res.message || 'Search saved to your Saved Items page.' });
    } catch (err) {
      onNotify?.({ type: 'error', text: err?.message || 'Unable to save search.' });
    } finally {
      setSavingSearch(false);
    }
  };

  return (
    <>
      {/* ================= FEATURED PRODUCTS SECTION (DYNAMIC FILTERING & SORT) ================= */}
      <div id="marketplace-catalog" className="unimart-section-header">
        <div className="d-flex align-items-end justify-content-between flex-wrap gap-3">
          <div>
            <div className="d-flex align-items-center gap-3 flex-wrap">
              <h3 className="unimart-section-title mb-0">
                <span>Marketplace Catalog</span>
                <span className="badge rounded-pill bg-light text-muted border fs-6 fw-semibold" aria-live="polite">
                  {totalDisplayCount}
                  {serverPagination?.truncated ? '+ Matching' : ''} {totalDisplayCount === 1 && !serverPagination?.truncated ? 'Item' : 'Items'} Available
                </span>
              </h3>
            </div>

            {/* Catalog Scope Tabs: [ All Listings ] [ My Listings (count) ] */}
            <div className="d-flex align-items-center gap-2 mt-3" role="tablist" aria-label="Catalog Scope">
              <button
                type="button"
                role="tab"
                aria-selected={catalogTab === 'all'}
                className={`unimart-pill-tab ${catalogTab === 'all' ? 'active' : ''}`}
                onClick={() => setCatalogTab('all')}
                id="tab-all-listings"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>apps</span>
                <span>All Listings</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={catalogTab === 'my'}
                className={`unimart-pill-tab ${catalogTab === 'my' ? 'active' : ''}`}
                onClick={() => {
                  if (!user) {
                    handleGoToLogin();
                    return;
                  }
                  setCatalogTab('my');
                }}
                id="tab-my-listings"
                title={!user ? "Sign in to view your listings" : "View your active listings"}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>person</span>
                <span>My Listings</span>
                <span className="unimart-tab-count-tag">{myListingsCount}</span>
              </button>
            </div>
          </div>

          {/* Filters & Sorting Toolbar */}
          <div className="d-flex align-items-center gap-2 flex-wrap unimart-catalog-controls">
            <MarketplaceFilters
              categories={categories}
              availableConditions={availableConditions}
              availableMeetupSpots={availableMeetupSpots}
              selectedCategory={selectedCategory}
              minPrice={minPrice}
              maxPrice={maxPrice}
              selectedConditions={selectedConditions}
              meetupSpot={meetupSpot}
              activeFilterCount={activeFilterCount}
              onApplyFilters={onApplyFilters}
              onResetFilters={onResetAllFilters}
            />
            <SortControl sortBy={sortBy} onChange={onSortChange} />
            {canSaveSearch && (
              <button
                type="button"
                id="save-current-search-btn"
                className="btn btn-sm btn-outline-danger rounded-pill px-3 d-inline-flex align-items-center gap-1 fw-semibold"
                onClick={() => setIsSaveSearchOpen((prev) => !prev)}
                title="Save current search and filters"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>bookmark_add</span>
                <span className="d-none d-sm-inline">Save Search</span>
              </button>
            )}
          </div>
        </div>

        {isSaveSearchOpen && canSaveSearch && (
          <form
            onSubmit={handleSaveCurrentSearch}
            className="d-flex flex-wrap align-items-center gap-2 mt-2 p-2 px-3 rounded-3 border bg-body-tertiary"
          >
            <input
              type="text"
              id="save-search-name-input"
              className="form-control form-control-sm rounded-pill flex-grow-1"
              style={{ maxWidth: '300px' }}
              maxLength={80}
              placeholder="Optional search label (e.g. Budget Textbooks)"
              value={saveSearchName}
              onChange={(e) => setSaveSearchName(e.target.value)}
              disabled={savingSearch}
            />
            <button
              type="submit"
              id="confirm-save-search-btn"
              className="btn btn-sm btn-danger rounded-pill px-3 fw-semibold"
              disabled={savingSearch}
            >
              {savingSearch ? 'Saving...' : 'Save'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary rounded-pill px-3"
              onClick={() => setIsSaveSearchOpen(false)}
            >
              Cancel
            </button>
          </form>
        )}

        {/* Dismissible Active Filter & Search Chips */}
        <AppliedFilterChips
          selectedCategory={selectedCategory}
          onClearCategory={() => setSelectedCategory('All')}
          searchQuery={searchQuery}
          onClearSearch={() => setSearchQuery('')}
          minPrice={minPrice}
          maxPrice={maxPrice}
          onClearPrice={onClearPriceFilter}
          selectedConditions={selectedConditions}
          onRemoveCondition={onRemoveConditionFilter}
          meetupSpot={meetupSpot}
          onClearMeetupSpot={onClearMeetupSpot}
          sellerId={sellerId}
          onClearSeller={onClearSeller}
          categories={categories}
          onResetAll={onResetAllFilters}
        />

        {serverPagination?.truncated && (
          <div
            className="alert alert-warning d-flex align-items-center justify-content-between gap-2 py-2 px-3 mt-2 mb-0 rounded-3 small"
            role="status"
            data-testid="search-truncation-notice"
          >
            <div className="d-flex align-items-center gap-2">
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>info</span>
              <span>
                Showing matches from the first {serverPagination.candidateCap || 500} catalog items. Add a category, price range, or more specific keyword to narrow your search.
              </span>
            </div>
            {hasAnyActiveQueryOrFilter && (
              <button
                type="button"
                className="btn btn-sm btn-outline-dark rounded-pill px-2 py-0 fw-semibold flex-shrink-0"
                onClick={onResetAllFilters}
              >
                Reset
              </button>
            )}
          </div>
        )}
      </div>

      {catalogTab === 'my' && user && (
        <SellerInsightsPanel user={user} myListings={filteredProducts} />
      )}

      {/* Product Cards Grid, Loading Skeleton, Error, or Empty State */}
      {listingsStatus === 'loading' && filteredProducts.length === 0 ? (
        <div className="unimart-products-grid" role="status" aria-busy="true" aria-label="Loading marketplace listings">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div key={idx} className="unimart-skeleton-card" aria-hidden="true">
              <div className="unimart-skeleton-block unimart-skeleton-img" />
              <div className="p-3 d-flex flex-column gap-2">
                <div className="unimart-skeleton-block" style={{ height: '12px', width: '55%' }} />
                <div className="unimart-skeleton-block" style={{ height: '18px', width: '88%' }} />
                <div className="unimart-skeleton-block" style={{ height: '12px', width: '48%' }} />
                <div className="d-flex justify-content-between align-items-center mt-2">
                  <div className="unimart-skeleton-block" style={{ height: '22px', width: '36%' }} />
                  <div className="unimart-skeleton-block rounded-circle" style={{ height: '36px', width: '36px' }} />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : listingsStatus === 'failed' && filteredProducts.length === 0 ? (
        <div className="unimart-empty-state" role="alert">
          <div className="unimart-empty-icon-box">
            <span className="material-symbols-outlined" style={{ fontSize: '36px', color: 'var(--unimart-danger)' }}>
              error_outline
            </span>
          </div>
          <h4 className="fw-bold mb-1">Unable to Load Listings</h4>
          <p className="text-muted small mb-3 text-center" style={{ maxWidth: '420px' }}>
            {listingsError || 'Something went wrong while fetching campus listings.'}
          </p>
          {onRetryLoad && (
            <button
              type="button"
              className="btn btn-dark rounded-pill px-4 py-2 fw-semibold btn-sm d-inline-flex align-items-center gap-2"
              onClick={onRetryLoad}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>refresh</span>
              <span>Try Again</span>
            </button>
          )}
        </div>
      ) : filteredProducts.length === 0 ? (
        catalogTab === 'my' && myListingsCount === 0 ? (
          <div className="unimart-empty-state">
            <div className="unimart-empty-icon-box">
              <span className="material-symbols-outlined" style={{ fontSize: '38px', color: 'var(--unimart-maroon)' }}>
                storefront
              </span>
            </div>
            <h4 className="fw-bold mb-1">You haven't listed anything yet</h4>
            <p className="text-muted small mb-3 text-center" style={{ maxWidth: '420px' }}>
              Share textbooks, handmade crafts, lab tools, or dorm essentials with fellow Chitkara students.
            </p>
            <button
              type="button"
              className="btn btn-dark rounded-pill px-4 py-2 fw-semibold btn-sm d-inline-flex align-items-center gap-2"
              onClick={handleSellClick}
              id="empty-state-sell-btn"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_circle</span>
              <span>Sell an Item</span>
            </button>
          </div>
        ) : !hasAnyActiveQueryOrFilter && totalAvailableCount === 0 ? (
          <div className="unimart-empty-state">
            <div className="unimart-empty-icon-box">
              <span className="material-symbols-outlined" style={{ fontSize: '38px', color: 'var(--unimart-maroon)' }}>
                inventory_2
              </span>
            </div>
            <h4 className="fw-bold mb-1">Marketplace is Currently Empty</h4>
            <p className="text-muted small mb-3 text-center" style={{ maxWidth: '420px' }}>
              There are no approved campus listings yet. Be the first to share textbooks, crafts, or lab gear.
            </p>
            <button
              type="button"
              className="btn btn-dark rounded-pill px-4 py-2 fw-semibold btn-sm d-inline-flex align-items-center gap-2"
              onClick={handleSellClick}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_circle</span>
              <span>Sell an Item</span>
            </button>
          </div>
        ) : (
          <div className="unimart-empty-state">
            <div className="unimart-empty-icon-box">
              <span className="material-symbols-outlined" style={{ fontSize: '38px', color: 'var(--unimart-maroon)' }}>
                search_off
              </span>
            </div>
            <h4 className="fw-bold mb-1">No Listings Found</h4>
            <p className="text-muted small mb-3 text-center" style={{ maxWidth: '440px' }}>
              {searchQuery.trim()
                ? `No products match "${searchQuery}" with your active filters in ${selectedCategory === 'All' ? 'any category' : (categories.find((c) => c.id === selectedCategory)?.name || selectedCategory)}.`
                : 'No products match the selected filters right now.'}
            </p>
            <div className="d-flex flex-wrap gap-2 justify-content-center">
              {searchQuery.trim() && (
                <button
                  type="button"
                  className="btn btn-outline-secondary rounded-pill px-3 py-2 fw-semibold btn-sm"
                  onClick={() => setSearchQuery('')}
                >
                  Clear Search
                </button>
              )}
              <button
                type="button"
                className="btn btn-dark rounded-pill px-4 py-2 fw-semibold btn-sm d-inline-flex align-items-center gap-2"
                onClick={onResetAllFilters}
                id="empty-reset-filters-btn"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>refresh</span>
                <span>Reset All Filters</span>
              </button>
            </div>
          </div>
        )
      ) : (
        <>
          <div className="unimart-products-grid">
            {paginatedProducts.map((item, idx) => (
              <ListingCard
                key={item.id}
                item={item}
                user={user}
                catalogTab={catalogTab}
                eagerImage={idx < 4}
                photoIndex={cardPhotoIndex[item.id] || 0}
                onPrevPhoto={handlePrevPhoto}
                onNextPhoto={handleNextPhoto}
                onSelectPhoto={handleSelectPhoto}
                onWishlistClick={handleWishlistClick}
                onChatClick={handleChatClick}
                onBuyClick={handleBuyClick}
                onEditListingClick={handleEditListingClick}
                onDeleteListingClick={handleDeleteListingClick}
                onToggleSoldClick={onToggleSoldClick}
                onOpenListing={onOpenListing}
              />
            ))}
          </div>

          {/* Pagination Controls */}
          <Pagination
            currentPage={activePage}
            totalItems={totalDisplayCount}
            pageSize={effectivePageSize}
            onPageChange={onPageChange}
            itemLabel="products"
            targetScrollId="marketplace-catalog"
          />
        </>
      )}
    </>
  );
});

export default ListingGrid;
