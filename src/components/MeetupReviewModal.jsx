import React, { useEffect, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import ListingImage from './ListingImage.jsx';

export default function MeetupReviewModal({
  isOpen,
  onClose,
  eligibleItems = [],
  subtotal = 0,
  onOpenSellerChat
}) {
  const closeBtnRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    const opener = document.activeElement;
    document.body.style.overflow = 'hidden';

    const focusTimer = setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 10);

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (onClose) onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
      if (opener && typeof opener.focus === 'function') {
        setTimeout(() => opener.focus(), 0);
      }
    };
  }, [isOpen, onClose]);

  const sellerGroups = useMemo(() => {
    const groupsMap = new Map();
    for (const item of eligibleItems) {
      const sellerKey = item.seller_id || item.seller || 'campus_seller';
      if (!groupsMap.has(sellerKey)) {
        groupsMap.set(sellerKey, {
          sellerId: sellerKey,
          sellerName: item.seller || 'Campus Seller',
          items: [],
          groupTotal: 0
        });
      }
      const group = groupsMap.get(sellerKey);
      group.items.push(item);
      group.groupTotal += Number(item.price) || 0;
    }
    return Array.from(groupsMap.values());
  }, [eligibleItems]);

  if (!isOpen) return null;

  const buildDraftMessage = (group) => {
    if (!group || group.items.length === 0) return '';
    if (group.items.length === 1) {
      const single = group.items[0];
      const spotPart = single.meetupSpot ? ` near ${single.meetupSpot}` : '';
      return `Hi! I'm interested in your ${single.title} listed for ₹${Number(single.price || 0).toLocaleString('en-IN')}${spotPart}. Is it still available, and can we arrange a campus meetup?`;
    }
    const itemsSummary = group.items
      .map((i) => `${i.title} (₹${Number(i.price || 0).toLocaleString('en-IN')})`)
      .join(', ');
    return `Hi! I'm interested in these listings: ${itemsSummary}. Are they still available to arrange an in-person campus meetup?`;
  };

  return (
    <div
      className="unimart-sell-modal-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && onClose) onClose();
      }}
    >
      <div
        className="unimart-sell-modal-box unimart-meetup-modal-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="meetup-review-title"
      >
        <div className="d-flex align-items-start justify-content-between gap-2 pb-3 mb-3 border-bottom">
          <div>
            <div className="d-inline-flex align-items-center gap-2 mb-1">
              <span className="material-symbols-outlined" style={{ fontSize: '22px', color: 'var(--unimart-maroon)' }}>
                handshake
              </span>
              <h2 id="meetup-review-title" className="h5 fw-bold mb-0">
                Review Campus Meetup Plan
              </h2>
            </div>
            <p className="text-muted small mb-0">
              Message each seller directly to confirm availability and arrange an in-person campus exchange.
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="unimart-close-btn flex-shrink-0"
            onClick={onClose}
            aria-label="Close meetup review"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
          </button>
        </div>

        {/* Prototype transparency disclaimer */}
        <div className="unimart-meetup-notice mb-3" role="note">
          <span className="material-symbols-outlined flex-shrink-0" style={{ fontSize: '18px' }}>info</span>
          <span>
            UniMart does not process online payments or automated bookings. Opening a chat prepares an editable draft—nothing is sent or reserved until you send it directly.
          </span>
        </div>

        {sellerGroups.length === 0 ? (
          <div className="text-center py-4 text-muted small">
            No eligible available items are currently selected.
          </div>
        ) : (
          <div className="d-flex flex-column gap-3 mb-3">
            {sellerGroups.map((group) => (
              <section key={group.sellerId} className="unimart-meetup-seller-card" aria-label={`Seller ${group.sellerName}`}>
                <div className="d-flex align-items-center justify-content-between gap-2 mb-2 pb-2 border-bottom">
                  <div className="d-flex align-items-center gap-2 min-w-0">
                    <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--unimart-maroon)' }}>
                      person
                    </span>
                    <span className="fw-bold text-truncate" style={{ fontSize: '0.9rem' }}>
                      {group.sellerName}
                    </span>
                  </div>
                  <span className="fw-bold small flex-shrink-0" style={{ color: 'var(--unimart-maroon)' }}>
                    Subtotal: ₹{group.groupTotal.toLocaleString('en-IN')}
                  </span>
                </div>

                <div className="d-flex flex-column gap-2 mb-3">
                  {group.items.map((item) => (
                    <div key={item.id} className="d-flex align-items-center gap-2">
                      <ListingImage
                        src={item.image}
                        alt={item.title}
                        className="unimart-meetup-item-thumb"
                        fallbackIcon={item.icon || 'shopping_bag'}
                        iconSize={18}
                      />
                      <div className="flex-grow-1 min-w-0">
                        <Link
                          to={`/listing/${item.id}`}
                          className="fw-semibold small text-decoration-none d-block text-truncate unimart-meetup-item-link"
                          onClick={onClose}
                        >
                          {item.title}
                        </Link>
                        <div className="text-muted d-flex align-items-center gap-2 flex-wrap" style={{ fontSize: '0.73rem' }}>
                          <span>₹{Number(item.price || 0).toLocaleString('en-IN')}</span>
                          {item.meetupSpot && (
                            <span className="d-inline-flex align-items-center gap-1">
                              <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>location_on</span>
                              {item.meetupSpot}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                <button
                  type="button"
                  className="unimart-sell-btn unimart-meetup-cta-btn w-100 justify-content-center"
                  style={{ fontSize: '0.84rem' }}
                  onClick={() => {
                    const draftText = buildDraftMessage(group);
                    const targetItem = group.items[0]?.listingObj || group.items[0];
                    if (onOpenSellerChat && targetItem) {
                      onOpenSellerChat(targetItem, draftText);
                    }
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>chat</span>
                  <span>Open Chat &amp; Draft Message to {group.sellerName}</span>
                </button>
              </section>
            ))}
          </div>
        )}

        <div className="d-flex align-items-center justify-content-between pt-3 border-top flex-wrap gap-2">
          <div>
            <div className="text-muted" style={{ fontSize: '0.74rem' }}>
              Estimated Total ({eligibleItems.length} {eligibleItems.length === 1 ? 'item' : 'items'})
            </div>
            <div className="fw-bolder fs-5" style={{ color: 'var(--unimart-maroon)' }}>
              ₹{Number(subtotal || 0).toLocaleString('en-IN')}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-outline-secondary rounded-pill px-4 py-2 fw-semibold btn-sm"
            onClick={onClose}
          >
            Close &amp; Keep Cart
          </button>
        </div>
      </div>
    </div>
  );
}
