import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../hooks/useFocusTrap.js';
import UniMartLoader from './UniMartLoader.jsx';

const ListingDetailsPage = lazy(() => import('../pages/ListingDetailsPage.jsx'));

const CLOSE_ANIMATION_MS = 220;

export default function ListingDetailsModal({ listing, onClose, onSelectListing }) {
  const [renderedListing, setRenderedListing] = useState(listing);
  const [isVisible, setIsVisible] = useState(false);
  const [isClosing, setIsClosing] = useState(false);

  const dialogRef = useRef(null);
  const scrollBodyRef = useRef(null);
  const closeBtnRef = useRef(null);
  const closeTimerRef = useRef(null);
  const rafRef = useRef(null);

  // Sync incoming listing prop and trigger smooth open animation
  useEffect(() => {
    if (listing) {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setRenderedListing(listing);
      setIsClosing(false);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = requestAnimationFrame(() => {
          setIsVisible(true);
        });
      });
    } else if (renderedListing && !isClosing) {
      setIsVisible(false);
      setRenderedListing(null);
    }

    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing]);

  const requestClose = useCallback(() => {
    if (isClosing || !renderedListing) return;
    setIsClosing(true);
    setIsVisible(false);

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const delay = prefersReducedMotion ? 0 : CLOSE_ANIMATION_MS;

    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setRenderedListing(null);
      setIsClosing(false);
      if (onClose) onClose();
    }, delay);
  }, [isClosing, renderedListing, onClose]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  // Scroll modal content to top when switching between related listings inside the modal
  useEffect(() => {
    if (!renderedListing?.id) return;
    scrollBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [renderedListing?.id]);

  // Trap keyboard focus inside modal while open
  useFocusTrap(Boolean(renderedListing) && !isClosing, dialogRef, {
    initialFocusRef: closeBtnRef
  });

  // Lock background page scroll (preserving scrollY) & handle Escape key
  useEffect(() => {
    if (!renderedListing) return undefined;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Let topmost nested modals/lightboxes handle Escape first
      const higherOverlay = document.querySelector(
        '.unimart-lightbox-overlay, .unimart-chat-modal-overlay, .unimart-sell-modal-overlay, .unimart-info-modal-overlay'
      );
      if (higherOverlay) return;
      e.preventDefault();
      requestClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [renderedListing, requestClose]);

  const handleSwitchListing = useCallback(
    (targetItem) => {
      if (!targetItem) return;
      setRenderedListing(targetItem);
      if (onSelectListing) onSelectListing(targetItem);
    },
    [onSelectListing]
  );

  if (!renderedListing) return null;

  const stateClass = isVisible && !isClosing ? 'is-open' : isClosing ? 'is-closing' : '';

  return createPortal(
    <div
      className={`unimart-detail-modal-overlay ${stateClass}`}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          requestClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className={`unimart-detail-modal-window ${stateClass}`}
        role="dialog"
        aria-modal="true"
        aria-label={renderedListing.title ? `${renderedListing.title} details` : 'Product details'}
      >
        <div ref={scrollBodyRef} className="unimart-detail-modal-scroll">
          <Suspense
            fallback={
              <div className="p-4">
                <UniMartLoader fullscreen={false} statusText="Loading product details..." />
              </div>
            }
          >
            <ListingDetailsPage
              listingId={renderedListing.id}
              initialItem={renderedListing}
              isModal={true}
              onCloseModal={requestClose}
              onOpenListingModal={handleSwitchListing}
              modalCloseButtonRef={closeBtnRef}
            />
          </Suspense>
        </div>
      </div>
    </div>,
    document.body
  );
}
