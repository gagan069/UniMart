import React, { useState, useEffect, useRef } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap.js';

export default function MarketplaceFilters({
  categories = [],
  availableConditions = [],
  availableMeetupSpots = [],
  selectedCategory = 'All',
  minPrice = '',
  maxPrice = '',
  selectedConditions = [],
  meetupSpot = '',
  activeFilterCount = 0,
  onApplyFilters,
  onResetFilters
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [draftCategory, setDraftCategory] = useState(selectedCategory);
  const [draftMinPrice, setDraftMinPrice] = useState(minPrice);
  const [draftMaxPrice, setDraftMaxPrice] = useState(maxPrice);
  const [draftConditions, setDraftConditions] = useState(selectedConditions);
  const [draftMeetupSpot, setDraftMeetupSpot] = useState(meetupSpot);
  const [priceError, setPriceError] = useState('');

  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const mobileDialogRef = useRef(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const mq = window.matchMedia('(max-width: 767.98px)');
    const onChange = () => setIsMobileViewport(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useFocusTrap(Boolean(isOpen && isMobileViewport), mobileDialogRef);

  // Sync draft state whenever panel opens or external filters reset
  const syncDrafts = () => {
    setDraftCategory(selectedCategory || 'All');
    setDraftMinPrice(minPrice || '');
    setDraftMaxPrice(maxPrice || '');
    setDraftConditions(Array.isArray(selectedConditions) ? selectedConditions : []);
    setDraftMeetupSpot(meetupSpot || '');
    setPriceError('');
  };

  const handleToggle = () => {
    if (!isOpen) {
      syncDrafts();
      setIsOpen(true);
    } else {
      setIsOpen(false);
    }
  };

  // Close on Escape and outside click (desktop popover)
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handleClickOutside = (e) => {
      // On mobile (< 768px), backdrop handles outside click explicitly
      if (typeof window !== 'undefined' && window.innerWidth < 768) return;
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setIsOpen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  const validatePriceInputs = (minVal, maxVal) => {
    const cleanMin = String(minVal ?? '').trim();
    const cleanMax = String(maxVal ?? '').trim();
    const numMin = cleanMin === '' ? null : Number(cleanMin);
    const numMax = cleanMax === '' ? null : Number(cleanMax);

    if (numMin !== null && (!Number.isFinite(numMin) || numMin < 0)) {
      return 'Minimum price must be a non-negative number.';
    }
    if (numMax !== null && (!Number.isFinite(numMax) || numMax < 0)) {
      return 'Maximum price must be a non-negative number.';
    }
    if (numMin !== null && numMax !== null && numMin > numMax) {
      return 'Minimum price cannot exceed maximum price.';
    }
    return '';
  };

  const handleConditionToggle = (cond) => {
    setDraftConditions((prev) =>
      prev.includes(cond) ? prev.filter((c) => c !== cond) : [...prev, cond]
    );
  };

  const handleApply = (e) => {
    if (e) e.preventDefault();
    const err = validatePriceInputs(draftMinPrice, draftMaxPrice);
    if (err) {
      setPriceError(err);
      return;
    }

    const sanitizedMin = draftMinPrice.trim() === '' ? '' : String(Math.floor(Number(draftMinPrice)));
    const sanitizedMax = draftMaxPrice.trim() === '' ? '' : String(Math.floor(Number(draftMaxPrice)));

    if (onApplyFilters) {
      onApplyFilters({
        category: draftCategory,
        minPrice: sanitizedMin,
        maxPrice: sanitizedMax,
        conditions: draftConditions,
        meetupSpot: draftMeetupSpot
      });
    }
    setIsOpen(false);
  };

  const handleReset = () => {
    setDraftCategory('All');
    setDraftMinPrice('');
    setDraftMaxPrice('');
    setDraftConditions([]);
    setDraftMeetupSpot('');
    setPriceError('');
    if (onResetFilters) onResetFilters();
    setIsOpen(false);
  };

  const filterFormContent = (
    <form onSubmit={handleApply} className="unimart-filters-form">
      <div className="d-flex align-items-center justify-content-between mb-3 pb-2 border-bottom">
        <div className="d-flex align-items-center gap-2">
          <span className="material-symbols-outlined" style={{ fontSize: '20px', color: 'var(--unimart-maroon)' }}>
            tune
          </span>
          <span className="fw-bold" style={{ fontSize: '0.98rem' }}>Filter Listings</span>
        </div>
        <button
          type="button"
          className="unimart-close-btn"
          style={{ width: '30px', height: '30px' }}
          onClick={() => setIsOpen(false)}
          aria-label="Close filters"
        >
          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
        </button>
      </div>

      {/* Category Filter */}
      <div className="mb-3">
        <label htmlFor="filter-category-select" className="form-label small fw-semibold mb-1">
          Category
        </label>
        <select
          id="filter-category-select"
          className="form-select form-select-sm rounded-3"
          value={draftCategory}
          onChange={(e) => setDraftCategory(e.target.value)}
        >
          <option value="All">All Categories</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>

      {/* Price Range */}
      <div className="mb-3">
        <span className="form-label small fw-semibold d-block mb-1">Price Range (₹ INR)</span>
        <div className="row g-2">
          <div className="col-6">
            <label htmlFor="filter-min-price" className="visually-hidden">Minimum price</label>
            <input
              id="filter-min-price"
              type="number"
              min="0"
              inputMode="numeric"
              placeholder="Min ₹"
              className={`form-control form-control-sm rounded-3 ${priceError ? 'is-invalid' : ''}`}
              value={draftMinPrice}
              onChange={(e) => {
                setDraftMinPrice(e.target.value);
                if (priceError) setPriceError('');
              }}
            />
          </div>
          <div className="col-6">
            <label htmlFor="filter-max-price" className="visually-hidden">Maximum price</label>
            <input
              id="filter-max-price"
              type="number"
              min="0"
              inputMode="numeric"
              placeholder="Max ₹"
              className={`form-control form-control-sm rounded-3 ${priceError ? 'is-invalid' : ''}`}
              value={draftMaxPrice}
              onChange={(e) => {
                setDraftMaxPrice(e.target.value);
                if (priceError) setPriceError('');
              }}
            />
          </div>
        </div>
        {priceError && (
          <div className="text-danger small mt-1" role="alert" style={{ fontSize: '0.74rem' }}>
            {priceError}
          </div>
        )}
      </div>

      {/* Condition */}
      {availableConditions.length > 0 && (
        <div className="mb-3">
          <span className="form-label small fw-semibold d-block mb-1">Condition</span>
          <div className="d-flex flex-wrap gap-2">
            {availableConditions.map((cond) => {
              const checked = draftConditions.includes(cond);
              return (
                <button
                  key={cond}
                  type="button"
                  aria-pressed={checked}
                  className={`unimart-filter-cond-pill ${checked ? 'active' : ''}`}
                  onClick={() => handleConditionToggle(cond)}
                >
                  {cond}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Meetup Spot */}
      {availableMeetupSpots.length > 0 && (
        <div className="mb-3">
          <label htmlFor="filter-meetup-select" className="form-label small fw-semibold mb-1">
            Campus Meetup Spot
          </label>
          <select
            id="filter-meetup-select"
            className="form-select form-select-sm rounded-3"
            value={draftMeetupSpot}
            onChange={(e) => setDraftMeetupSpot(e.target.value)}
          >
            <option value="">Any meetup spot</option>
            {availableMeetupSpots.map((spot) => (
              <option key={spot} value={spot}>
                {spot}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Actions */}
      <div className="d-flex align-items-center gap-2 pt-2 border-top">
        <button
          type="button"
          className="btn btn-sm btn-outline-secondary rounded-pill px-3 flex-fill fw-semibold"
          onClick={handleReset}
          id="filters-reset-btn"
        >
          Reset
        </button>
        <button
          type="submit"
          className="unimart-sell-btn btn-sm justify-content-center py-2 px-3 flex-fill"
          style={{ fontSize: '0.82rem' }}
          id="filters-apply-btn"
        >
          Apply Filters
        </button>
      </div>
    </form>
  );

  return (
    <div className="position-relative" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        id="marketplace-filters-btn"
        className={`unimart-filter-trigger-btn ${activeFilterCount > 0 || isOpen ? 'active' : ''}`}
        onClick={handleToggle}
        aria-expanded={isOpen}
        aria-controls="marketplace-filters-panel"
      >
        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>tune</span>
        <span>Filters</span>
        {activeFilterCount > 0 && (
          <span className="unimart-filter-count-pill">{activeFilterCount}</span>
        )}
      </button>

      {/* Desktop Popover (>= 768px) — only mounted on non-mobile viewports */}
      {isOpen && !isMobileViewport && (
        <div
          id="marketplace-filters-panel"
          role="dialog"
          aria-label="Filter Marketplace Listings"
          className="unimart-popover-menu unimart-filters-popover p-3"
        >
          {filterFormContent}
        </div>
      )}

      {/* Mobile Bottom Sheet (< 768px) — only mounted on mobile viewports */}
      {isOpen && isMobileViewport && (
        <div
          className="unimart-mobile-sheet-backdrop"
          onClick={() => setIsOpen(false)}
          role="presentation"
        >
          <div
            ref={mobileDialogRef}
            id="marketplace-filters-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Filter Marketplace Listings"
            className="unimart-mobile-profile-sheet"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="unimart-mobile-sheet-handle" aria-hidden="true" />
            {filterFormContent}
          </div>
        </div>
      )}
    </div>
  );
}
