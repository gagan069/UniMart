import React, { useState, useEffect, useRef } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap.js';

export default function ProductImageGallery({
  photos = [],
  title = 'Product photo',
  categoryIcon = 'sell',
  condition = '',
  themeClass = 'theme-academic'
}) {
  const validPhotos = Array.isArray(photos) ? photos.filter(Boolean) : [];
  const [activeIndex, setActiveIndex] = useState(0);
  const [brokenUrls, setBrokenUrls] = useState({});
  const [isFullscreen, setIsFullscreen] = useState(false);

  const touchStartX = useRef(null);
  const triggerBtnRef = useRef(null);
  const closeModalBtnRef = useRef(null);
  const lightboxRef = useRef(null);
  const prevOverflowRef = useRef('');

  // Reset active index when product photos change
  const photosSignature = validPhotos.join('|');
  const [prevSig, setPrevSig] = useState(photosSignature);
  if (photosSignature !== prevSig) {
    setPrevSig(photosSignature);
    setActiveIndex(0);
    setBrokenUrls({});
    setIsFullscreen(false);
  }

  const total = validPhotos.length;
  const safeIndex = total > 0 ? Math.min(activeIndex, total - 1) : 0;
  const currentUrl = total > 0 ? validPhotos[safeIndex] : null;
  const isCurrentBroken = !currentUrl || Boolean(brokenUrls[currentUrl]);
  const hasMultiple = total > 1;

  useFocusTrap(Boolean(isFullscreen && !isCurrentBroken), lightboxRef, {
    initialFocusRef: closeModalBtnRef,
    restoreFocus: false
  });

  const handlePrev = () => {
    if (total <= 1) return;
    setActiveIndex((prev) => (prev - 1 + total) % total);
  };

  const handleNext = () => {
    if (total <= 1) return;
    setActiveIndex((prev) => (prev + 1) % total);
  };

  // Fullscreen keyboard navigation, Escape closing, body scroll lock & focus restore
  useEffect(() => {
    if (!isFullscreen) return;

    const triggerEl = triggerBtnRef.current;
    prevOverflowRef.current = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const timer = setTimeout(() => {
      closeModalBtnRef.current?.focus();
    }, 10);

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setIsFullscreen(false);
      } else if (e.key === 'ArrowLeft' && total > 1) {
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + total) % total);
      } else if (e.key === 'ArrowRight' && total > 1) {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % total);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflowRef.current;
      // Restore focus to gallery expand trigger
      setTimeout(() => {
        triggerEl?.focus();
      }, 0);
    };
  }, [isFullscreen, total]);

  const handleTouchStart = (e) => {
    if (total <= 1 || !e.touches || e.touches.length === 0) return;
    touchStartX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = (e) => {
    if (total <= 1 || touchStartX.current === null || !e.changedTouches || e.changedTouches.length === 0) {
      touchStartX.current = null;
      return;
    }
    const deltaX = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    if (Math.abs(deltaX) < 36) return;
    if (deltaX > 0) {
      handlePrev();
    } else {
      handleNext();
    }
  };

  const handleImageError = (url) => {
    if (!url) return;
    setBrokenUrls((prev) => ({ ...prev, [url]: true }));
  };

  return (
    <div className="unimart-detail-gallery">
      {/* Main Display Frame */}
      <div
        className={`unimart-gallery-main-frame ${themeClass}`}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        tabIndex={hasMultiple ? 0 : undefined}
        onKeyDown={(e) => {
          if (!hasMultiple) return;
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            handlePrev();
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            handleNext();
          }
        }}
        aria-label={hasMultiple ? `${title} image gallery (${safeIndex + 1} of ${total})` : undefined}
      >
        {isCurrentBroken ? (
          <div className="unimart-gallery-fallback">
            <div className="unimart-gallery-fallback-icon">
              <span className="material-symbols-outlined" style={{ fontSize: '42px' }}>
                {categoryIcon || 'image'}
              </span>
            </div>
            <span className="small fw-semibold text-muted mt-2">
              {currentUrl ? 'Image could not be loaded' : 'No photo provided'}
            </span>
          </div>
        ) : (
          <img
            src={currentUrl}
            alt={hasMultiple ? `${title} — photo ${safeIndex + 1} of ${total}` : title}
            className="unimart-gallery-main-img"
            decoding="async"
            fetchPriority="high"
            onError={() => handleImageError(currentUrl)}
          />
        )}

        {condition && (
          <span className="unimart-detail-condition-pill">{condition}</span>
        )}

        {hasMultiple && (
          <>
            <button
              type="button"
              className="unimart-gallery-arrow unimart-gallery-prev"
              onClick={handlePrev}
              aria-label="Previous product image"
              title="Previous photo"
            >
              <span className="material-symbols-outlined">chevron_left</span>
            </button>
            <button
              type="button"
              className="unimart-gallery-arrow unimart-gallery-next"
              onClick={handleNext}
              aria-label="Next product image"
              title="Next photo"
            >
              <span className="material-symbols-outlined">chevron_right</span>
            </button>
            <div className="unimart-gallery-counter" aria-live="polite">
              {safeIndex + 1} / {total}
            </div>
          </>
        )}

        {!isCurrentBroken && (
          <button
            ref={triggerBtnRef}
            type="button"
            className="unimart-gallery-expand-btn"
            onClick={() => setIsFullscreen(true)}
            aria-label="View full-screen image preview"
            title="Expand photo"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>open_in_full</span>
          </button>
        )}
      </div>

      {/* Thumbnail Strip (shown only when > 1 image exists) */}
      {hasMultiple && (
        <div className="unimart-gallery-thumbs" role="group" aria-label="Product thumbnails">
          {validPhotos.map((url, idx) => {
            const isSelected = idx === safeIndex;
            const isThumbBroken = Boolean(brokenUrls[url]);
            return (
              <button
                key={`${url}-${idx}`}
                type="button"
                className={`unimart-gallery-thumb-btn ${isSelected ? 'active' : ''}`}
                onClick={() => setActiveIndex(idx)}
                aria-label={`View photo ${idx + 1} of ${total}`}
                aria-current={isSelected ? 'true' : undefined}
              >
                {isThumbBroken ? (
                  <span className="material-symbols-outlined text-muted" style={{ fontSize: '22px' }}>
                    broken_image
                  </span>
                ) : (
                  <img
                    src={url}
                    alt={`${title} thumbnail ${idx + 1}`}
                    loading="lazy"
                    decoding="async"
                    onError={() => handleImageError(url)}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Fullscreen Accessible Image Preview Modal */}
      {isFullscreen && !isCurrentBroken && (
        <div
          ref={lightboxRef}
          className="unimart-lightbox-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`Full-screen preview of ${title}`}
          onClick={() => setIsFullscreen(false)}
        >
          <div className="unimart-lightbox-topbar" onClick={(e) => e.stopPropagation()}>
            <span className="text-white fw-semibold small text-truncate">
              {title}{hasMultiple ? ` (${safeIndex + 1} / ${total})` : ''}
            </span>
            <button
              ref={closeModalBtnRef}
              type="button"
              className="unimart-lightbox-close-btn"
              onClick={() => setIsFullscreen(false)}
              aria-label="Close full-screen preview"
            >
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>

          <div
            className="unimart-lightbox-stage"
            onClick={(e) => e.stopPropagation()}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
          >
            {hasMultiple && (
              <button
                type="button"
                className="unimart-lightbox-nav prev"
                onClick={handlePrev}
                aria-label="Previous image"
              >
                <span className="material-symbols-outlined">chevron_left</span>
              </button>
            )}

            <img
              src={currentUrl}
              alt={hasMultiple ? `${title} — photo ${safeIndex + 1} of ${total}` : title}
              className="unimart-lightbox-img"
            />

            {hasMultiple && (
              <button
                type="button"
                className="unimart-lightbox-nav next"
                onClick={handleNext}
                aria-label="Next image"
              >
                <span className="material-symbols-outlined">chevron_right</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
