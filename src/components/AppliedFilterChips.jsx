import React from 'react';

export default function AppliedFilterChips({
  selectedCategory = 'All',
  onClearCategory,
  searchQuery = '',
  onClearSearch,
  minPrice = '',
  maxPrice = '',
  onClearPrice,
  selectedConditions = [],
  onRemoveCondition,
  meetupSpot = '',
  onClearMeetupSpot,
  sellerId = '',
  onClearSeller,
  categories = [],
  onResetAll
}) {
  const hasCategory = selectedCategory !== 'All';
  const hasSearch = searchQuery.trim() !== '';
  const hasPrice = minPrice !== '' || maxPrice !== '';
  const hasConditions = Array.isArray(selectedConditions) && selectedConditions.length > 0;
  const hasMeetup = Boolean(meetupSpot && meetupSpot.trim());
  const hasSeller = Boolean(sellerId && String(sellerId).trim());

  if (!hasCategory && !hasSearch && !hasPrice && !hasConditions && !hasMeetup && !hasSeller) {
    return null;
  }

  const categoryLabel =
    categories.find((c) => c.id === selectedCategory)?.name ||
    (selectedCategory === 'Pending' ? 'Waiting Approval' : selectedCategory);

  const priceLabel =
    minPrice !== '' && maxPrice !== ''
      ? `₹${Number(minPrice).toLocaleString('en-IN')} – ₹${Number(maxPrice).toLocaleString('en-IN')}`
      : minPrice !== ''
      ? `From ₹${Number(minPrice).toLocaleString('en-IN')}`
      : `Up to ₹${Number(maxPrice).toLocaleString('en-IN')}`;

  return (
    <div className="unimart-applied-chips-bar d-flex align-items-center gap-2 flex-wrap mt-2">
      {hasCategory && (
        <span className="unimart-applied-chip">
          <span className="text-muted">Category:</span>
          <strong>{categoryLabel}</strong>
          <button
            type="button"
            className="unimart-chip-remove"
            aria-label="Remove category filter"
            onClick={onClearCategory}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
          </button>
        </span>
      )}

      {hasSearch && (
        <span className="unimart-applied-chip">
          <span className="text-muted">Search:</span>
          <strong>&ldquo;{searchQuery.trim()}&rdquo;</strong>
          <button
            type="button"
            className="unimart-chip-remove"
            aria-label="Clear search filter"
            onClick={onClearSearch}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
          </button>
        </span>
      )}

      {hasPrice && (
        <span className="unimart-applied-chip">
          <span className="text-muted">Price:</span>
          <strong>{priceLabel}</strong>
          <button
            type="button"
            className="unimart-chip-remove"
            aria-label="Clear price range filter"
            onClick={onClearPrice}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
          </button>
        </span>
      )}

      {hasConditions &&
        selectedConditions.map((cond) => (
          <span key={`cond-${cond}`} className="unimart-applied-chip">
            <span className="text-muted">Condition:</span>
            <strong>{cond}</strong>
            <button
              type="button"
              className="unimart-chip-remove"
              aria-label={`Remove ${cond} condition filter`}
              onClick={() => onRemoveCondition && onRemoveCondition(cond)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
            </button>
          </span>
        ))}

      {hasMeetup && (
        <span className="unimart-applied-chip">
          <span className="text-muted">Meetup:</span>
          <strong>{meetupSpot}</strong>
          <button
            type="button"
            className="unimart-chip-remove"
            aria-label="Remove meetup spot filter"
            onClick={onClearMeetupSpot}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
          </button>
        </span>
      )}

      {hasSeller && (
        <span className="unimart-applied-chip">
          <span className="text-muted">Seller:</span>
          <strong>Selected Seller</strong>
          <button
            type="button"
            className="unimart-chip-remove"
            aria-label="Clear seller filter"
            onClick={onClearSeller}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
          </button>
        </span>
      )}

      <button
        type="button"
        className="btn btn-link btn-sm text-decoration-none text-danger fw-semibold p-0 ms-1"
        onClick={onResetAll}
        id="applied-filters-clear-all"
      >
        Clear all
      </button>
    </div>
  );
}
