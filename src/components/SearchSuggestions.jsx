import React from 'react';
import { CATEGORY_THEME_MAP, resolveCategoryId, formatListingPrice } from '../lib/constants.js';
import ListingImage from './ListingImage.jsx';

export default function SearchSuggestions({
  isOpen,
  query,
  suggestions,
  activeIndex = -1,
  onSelectProduct,
  onSelectCategory,
  onSelectRecent,
  onClearRecent,
  listboxId = 'unimart-search-suggestions'
}) {
  if (!isOpen) return null;

  const { recent = [], categories = [], products = [] } = suggestions || {};
  const trimmed = (query || '').trim();

  // Hide panel completely when input is blank and there are no recent searches
  if (!trimmed && recent.length === 0) {
    return null;
  }

  const hasMatches = recent.length > 0 || categories.length > 0 || products.length > 0;
  const productsStartIdx = categories.length;

  return (
    <div
      id={listboxId}
      role="listbox"
      aria-label="Search suggestions"
      className="unimart-search-suggestions-panel shadow-lg"
    >
      {!trimmed && recent.length > 0 && (
        <div className="unimart-sug-section">
          <div className="unimart-sug-section-header">
            <span>Recent Searches</span>
            <button
              type="button"
              className="btn btn-link btn-sm p-0 text-decoration-none text-danger fw-semibold"
              style={{ fontSize: '0.72rem' }}
              onMouseDown={(e) => {
                e.preventDefault();
                if (onClearRecent) onClearRecent();
              }}
            >
              Clear history
            </button>
          </div>
          {recent.map((term, itemIdx) => (
            <button
              key={`recent-${term}`}
              id={`${listboxId}-opt-${itemIdx}`}
              type="button"
              role="option"
              aria-selected={activeIndex === itemIdx}
              className={`unimart-sug-item ${activeIndex === itemIdx ? 'is-active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                if (onSelectRecent) onSelectRecent(term);
              }}
            >
              <span className="material-symbols-outlined unimart-sug-icon" style={{ fontSize: '18px' }}>
                history
              </span>
              <span className="text-truncate flex-grow-1 text-start">{term}</span>
              <span className="material-symbols-outlined text-muted" style={{ fontSize: '15px' }}>
                north_west
              </span>
            </button>
          ))}
        </div>
      )}

      {trimmed && !hasMatches && (
        <div className="unimart-sug-empty px-3 py-3 text-center text-muted small">
          No instant matches for &ldquo;{trimmed}&rdquo;
        </div>
      )}

      {trimmed && categories.length > 0 && (
        <div className="unimart-sug-section">
          <div className="unimart-sug-section-header">
            <span>Categories</span>
          </div>
          {categories.map((cat, itemIdx) => (
            <button
              key={`cat-${cat.id}`}
              id={`${listboxId}-opt-${itemIdx}`}
              type="button"
              role="option"
              aria-selected={activeIndex === itemIdx}
              className={`unimart-sug-item ${activeIndex === itemIdx ? 'is-active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                if (onSelectCategory) onSelectCategory(cat.id);
              }}
            >
              <span className="material-symbols-outlined unimart-sug-icon" style={{ fontSize: '18px' }}>
                {cat.icon || 'category'}
              </span>
              <span className="text-truncate flex-grow-1 text-start">
                In <strong className="fw-semibold">{cat.name}</strong>
              </span>
              <span className="unimart-sug-kind-badge">Category</span>
            </button>
          ))}
        </div>
      )}

      {trimmed && products.length > 0 && (
        <div className="unimart-sug-section">
          <div className="unimart-sug-section-header">
            <span>Listings</span>
          </div>
          {products.map((item, idx) => {
            const itemIdx = productsStartIdx + idx;
            const thumb = item.image || (item.photos && item.photos[0]);
            const themeClass = CATEGORY_THEME_MAP[resolveCategoryId(item)] || 'theme-academic';

            return (
              <button
                key={`prod-${item.id}`}
                id={`${listboxId}-opt-${itemIdx}`}
                type="button"
                role="option"
                aria-selected={activeIndex === itemIdx}
                className={`unimart-sug-item ${activeIndex === itemIdx ? 'is-active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (onSelectProduct) onSelectProduct(item);
                }}
              >
                <ListingImage
                  src={thumb}
                  alt=""
                  className="unimart-sug-thumb"
                  fallbackClassName={themeClass}
                  fallbackIcon={item.icon || 'sell'}
                  iconSize={16}
                />
                <div className="flex-grow-1 text-start" style={{ minWidth: 0 }}>
                  <div className="text-truncate fw-semibold" style={{ fontSize: '0.84rem' }}>
                    {item.title}
                  </div>
                  <div className="text-truncate text-muted" style={{ fontSize: '0.72rem' }}>
                    {item.category}{item.condition ? ` • ${item.condition}` : ''}
                  </div>
                </div>
                <span className="fw-bold flex-shrink-0" style={{ fontSize: '0.84rem', color: 'var(--unimart-maroon)' }}>
                  {formatListingPrice(item.price)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
