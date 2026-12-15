import React, { useRef, useEffect, memo } from 'react';
import { useSearchAutocomplete } from '../hooks/useSearchAutocomplete.js';
import SearchSuggestions from './SearchSuggestions.jsx';

const CategoryBar = memo(function CategoryBar({
  searchQuery,
  setSearchQuery,
  categoryDefs,
  selectedCategory,
  setSelectedCategory,
  getCategoryCount,
  pendingCount,
  visibleListings = [],
  onNavigateToListing,
  onSearchSubmit
}) {
  const pillsRef = useRef(null);

  const {
    containerRef: mobileSearchRef,
    isOpen: isMobileSugOpen,
    setIsOpen: setMobileSugOpen,
    activeIndex: mobileSugActiveIdx,
    suggestions: mobileSuggestions,
    handleInputChange,
    handleInputKeyDown,
    handleSubmit: handleMobileSearchSubmit,
    triggerSelectProduct,
    triggerSelectCategory,
    triggerSelectRecent,
    handleClearRecent
  } = useSearchAutocomplete({
    searchQuery,
    setSearchQuery,
    visibleListings,
    onSelectCategory: setSelectedCategory,
    onSelectProduct: onNavigateToListing,
    onSearchSubmit
  });

  useEffect(() => {
    const el = pillsRef.current;
    if (!el) return;
    const handleWheel = (e) => {
      // Normal vertical mouse wheel over the row scrolls it sideways
      if (e.deltaY !== 0) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleWheel);
    };
  }, []);

  return (
    <>
      {/* Responsive Mobile Search Bar */}
      <div className="unimart-mobile-search-bar d-md-none px-3 py-2 border-bottom">
        <div ref={mobileSearchRef} className="position-relative">
          <form className="unimart-search-bar w-100" onSubmit={handleMobileSearchSubmit} role="search">
            <span className="material-symbols-outlined text-muted me-2" style={{ fontSize: '20px' }}>
              search
            </span>
            <input
              type="text"
              role="combobox"
              placeholder="Search textbooks, crafts, tech..."
              className="unimart-search-input"
              value={searchQuery}
              onFocus={() => setMobileSugOpen(true)}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={handleInputKeyDown}
              aria-label="Search marketplace products"
              aria-autocomplete="list"
              aria-expanded={isMobileSugOpen}
              aria-controls="mobile-search-suggestions"
              aria-activedescendant={
                isMobileSugOpen && mobileSugActiveIdx >= 0
                  ? `mobile-search-suggestions-opt-${mobileSugActiveIdx}`
                  : undefined
              }
            />
            {searchQuery && (
              <button
                type="button"
                className="btn btn-sm btn-link text-muted p-0 me-1 d-flex align-items-center"
                onClick={() => {
                  setSearchQuery('');
                  setMobileSugOpen(false);
                  if (onSearchSubmit) onSearchSubmit('');
                }}
                title="Clear search"
                aria-label="Clear search"
                style={{ textDecoration: 'none' }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
              </button>
            )}
          </form>

          <SearchSuggestions
            listboxId="mobile-search-suggestions"
            isOpen={isMobileSugOpen}
            query={searchQuery}
            suggestions={mobileSuggestions}
            activeIndex={mobileSugActiveIdx}
            onSelectProduct={triggerSelectProduct}
            onSelectCategory={triggerSelectCategory}
            onSelectRecent={triggerSelectRecent}
            onClearRecent={handleClearRecent}
          />
        </div>
      </div>

      {/* Category Pills Subnav */}
      <div className="unimart-subnav">
        <div ref={pillsRef} className="unimart-cat-pills" role="tablist" aria-label="Category Filters">
          {categoryDefs.map((cat) => {
            const isActive = selectedCategory === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`unimart-pill-tab ${isActive ? 'active' : ''}`}
                onClick={() => setSelectedCategory(cat.key)}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {cat.icon}
                </span>
                <span>{cat.name}</span>
                <span className="unimart-tab-count-tag">{getCategoryCount(cat.key)}</span>
              </button>
            );
          })}

          {pendingCount > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={selectedCategory === 'Pending'}
              className={`unimart-pill-tab unimart-pill-pending ${selectedCategory === 'Pending' ? 'active' : ''}`}
              onClick={() => setSelectedCategory(selectedCategory === 'Pending' ? 'All' : 'Pending')}
              title="View items waiting to be approved"
            >
              <span className="material-symbols-outlined unimart-timer-pulse" style={{ fontSize: '18px', color: '#d97706' }}>
                schedule
              </span>
              <span>Waiting Approval</span>
              <span className="unimart-tab-count-tag count-pending">{pendingCount}</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
});

export default CategoryBar;
