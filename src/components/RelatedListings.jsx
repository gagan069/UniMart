import React, { memo, useCallback, useState } from 'react';
import ListingCard from './ListingCard.jsx';

const RelatedListings = memo(function RelatedListings({
  items = [],
  user,
  onOpenListing,
  onWishlistClick,
  onChatClick,
  onBuyClick
}) {
  const [photoIndexMap, setPhotoIndexMap] = useState({});

  const handlePrevPhoto = useCallback((e, itemId, totalPhotos) => {
    if (e) e.stopPropagation();
    setPhotoIndexMap((prev) => ({
      ...prev,
      [itemId]: ((prev[itemId] || 0) - 1 + totalPhotos) % totalPhotos
    }));
  }, []);

  const handleNextPhoto = useCallback((e, itemId, totalPhotos) => {
    if (e) e.stopPropagation();
    setPhotoIndexMap((prev) => ({
      ...prev,
      [itemId]: ((prev[itemId] || 0) + 1) % totalPhotos
    }));
  }, []);

  const handleSelectPhoto = useCallback((id, idx) => {
    setPhotoIndexMap((prev) => ({ ...prev, [id]: idx }));
  }, []);

  if (!Array.isArray(items) || items.length === 0) {
    return null;
  }

  return (
    <section className="unimart-related-section mt-5 pt-4 border-top" aria-label="Related Campus Listings">
      <div className="d-flex align-items-center justify-content-between mb-3">
        <div>
          <h3 className="fw-bold mb-1" style={{ fontSize: '1.25rem' }}>
            Related Campus Listings
          </h3>
          <p className="text-muted small mb-0">
            More available items from similar campus categories
          </p>
        </div>
      </div>

      <div className="unimart-products-grid">
        {items.map((relItem) => (
          <ListingCard
            key={relItem.id}
            item={relItem}
            user={user}
            catalogTab="all"
            photoIndex={photoIndexMap[relItem.id] || 0}
            onPrevPhoto={handlePrevPhoto}
            onNextPhoto={handleNextPhoto}
            onSelectPhoto={handleSelectPhoto}
            onWishlistClick={onWishlistClick}
            onChatClick={onChatClick}
            onBuyClick={onBuyClick}
            onOpenListing={onOpenListing}
          />
        ))}
      </div>
    </section>
  );
});

export default RelatedListings;
