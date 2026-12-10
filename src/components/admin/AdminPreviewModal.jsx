import React, { useState, useEffect, useRef } from 'react';
import ListingCard from '../ListingCard.jsx';
import ListingImage from '../ListingImage.jsx';
import { useFocusTrap } from '../../hooks/useFocusTrap.js';
import {
  computeListingDiff,
  formatAdminTimestamp,
  getListingPhotos,
  isBooksCategory,
  resolveListingSellerMeta
} from '../../lib/adminReviewUtils.js';

export default function AdminPreviewModal({
  isOpen,
  item,
  isOwnListing = false,
  onClose,
  onApprove,
  onReject
}) {
  const [photoIdxCurrent, setPhotoIdxCurrent] = useState(0);
  const [photoIdxProposed, setPhotoIdxProposed] = useState(0);
  const [enlargedPhoto, setEnlargedPhoto] = useState(null);
  const closeBtnRef = useRef(null);
  const sheetRef = useRef(null);

  useFocusTrap(Boolean(isOpen && item && !enlargedPhoto), sheetRef, { initialFocusRef: closeBtnRef });

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (enlargedPhoto) {
          setEnlargedPhoto(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose, enlargedPhoto]);

  if (!isOpen || !item) return null;

  const isEdit = Boolean(item.hasPendingEdit);
  const isPending = item.status === 'pending' || isEdit;
  const seller = resolveListingSellerMeta(item);
  const currentPhotos = getListingPhotos(item);
  const diff = isEdit ? computeListingDiff(item) : null;
  const proposedPhotos = diff ? diff.proposedPhotos : currentPhotos;
  const proposedItem = diff ? diff.proposedItemSnapshot : null;

  const changedMap = {};
  if (diff) {
    for (const f of diff.diffFields) {
      changedMap[f.key] = f.isChanged;
    }
    changedMap.photos = diff.isPhotosChanged;
  }

  const submittedDateStr = formatAdminTimestamp(item.created_at, item.submittedAt || 'Today');
  const editSubmittedDateStr = formatAdminTimestamp(
    item.pendingEditCreatedAt || item.created_at,
    'Recently'
  );

  const newListingPreviewItem = {
    ...item,
    status: 'approved'
  };

  return (
    <div
      className="adm-modal-backdrop adm-preview-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-preview-title"
    >
      <div
        ref={sheetRef}
        className={`adm-preview-sheet ${isEdit ? 'is-comparison' : 'is-single'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="adm-preview-header">
          <div className="adm-preview-head-info">
            <div className="adm-preview-badges">
              <span className="adm-mono-id">#{item.id}</span>
              <span className={`adm-status-chip ${isEdit ? 'badge-pending' : isPending ? 'badge-pending' : 'badge-approved'}`}>
                {isEdit ? 'Proposed edit review' : isPending ? 'New submission' : item.status}
              </span>
            </div>
            <h3 id="admin-preview-title" className="adm-preview-title">
              {isEdit ? `Review proposed edits — ${item.title}` : item.title}
            </h3>
            <p className="adm-preview-subtitle">
              {isEdit
                ? 'Side-by-side comparison of live catalog listing against submitted student updates.'
                : 'Inspect product card presentation, photographs, and seller submission details.'}
            </p>
          </div>

          <button
            ref={closeBtnRef}
            type="button"
            className="adm-icon-btn"
            onClick={onClose}
            aria-label="Close preview"
            title="Close (Esc)"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
          </button>
        </div>

        <div className="adm-preview-body">
          {!isEdit ? (
            <div className="row g-4 align-items-start">
              <div className="col-lg-5 col-md-6 col-12">
                <div className="adm-preview-stage-card">
                  <div className="adm-stage-label">Catalog card preview</div>
                  <div className="adm-card-holder">
                    <ListingCard
                      item={newListingPreviewItem}
                      catalogTab="all"
                      photoIndex={photoIdxCurrent}
                      onPrevPhoto={(e) => {
                        e.stopPropagation();
                        setPhotoIdxCurrent((prev) => (prev > 0 ? prev - 1 : currentPhotos.length - 1));
                      }}
                      onNextPhoto={(e) => {
                        e.stopPropagation();
                        setPhotoIdxCurrent((prev) => (prev < currentPhotos.length - 1 ? prev + 1 : 0));
                      }}
                      onSelectPhoto={(_, idx) => setPhotoIdxCurrent(idx)}
                    />
                  </div>
                </div>
              </div>

              <div className="col-lg-7 col-md-6 col-12">
                <div className="adm-preview-detail-stack">
                  <div className="adm-inspector-section">
                    <h4 className="adm-section-subhead">Seller description</h4>
                    <div className="adm-preview-desc-surface">
                      {item.description || 'No additional description provided by the seller.'}
                    </div>
                  </div>

                  <dl className="adm-spec-grid">
                    <div className="adm-spec-cell">
                      <dt>Category</dt>
                      <dd>{item.category}{item.subcategory ? ` · ${item.subcategory}` : ''}</dd>
                    </div>
                    <div className="adm-spec-cell">
                      <dt>Condition</dt>
                      <dd>{item.condition || 'Good'}</dd>
                    </div>
                    <div className="adm-spec-cell">
                      <dt>Campus meetup spot</dt>
                      <dd>{item.notes || 'Library Entrance'}</dd>
                    </div>
                    <div className="adm-spec-cell">
                      <dt>Submitted</dt>
                      <dd>{submittedDateStr}</dd>
                    </div>
                    {isBooksCategory(item.category_id, item.category) && (
                      <div className="adm-spec-cell adm-spec-span-2">
                        <dt>Study notes</dt>
                        <dd>{item.hasNotes || item.has_notes ? 'Handwritten notes included' : 'Not included'}</dd>
                      </div>
                    )}
                  </dl>

                  <div className="adm-inspector-section">
                    <div className="d-flex align-items-center justify-content-between mb-2">
                      <h4 className="adm-section-subhead mb-0">Photographs ({currentPhotos.length})</h4>
                      {currentPhotos.length > 0 && (
                        <span className="adm-hint-text">Click thumbnail to enlarge</span>
                      )}
                    </div>
                    <div className="adm-inspector-thumbs">
                      {currentPhotos.map((imgUrl, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className={`adm-thumb-btn adm-thumb-lg ${photoIdxCurrent === idx ? 'is-selected' : ''}`}
                          onClick={() => {
                            setPhotoIdxCurrent(idx);
                            setEnlargedPhoto(imgUrl);
                          }}
                          aria-label={`View photo ${idx + 1}`}
                        >
                          <ListingImage
                            src={imgUrl}
                            alt={`Thumbnail ${idx + 1}`}
                            className="adm-thumb-img"
                            fallbackIcon="broken_image"
                            iconSize={20}
                          />
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="adm-inspector-section">
                    <h4 className="adm-section-subhead">Seller account</h4>
                    <div className="adm-seller-box">
                      <div className="adm-seller-monogram" aria-hidden="true">
                        {seller.name.charAt(0).toUpperCase()}
                      </div>
                      <div className="adm-seller-lines">
                        <div className="adm-seller-title">{seller.name}</div>
                        <div className="adm-seller-meta">
                          {seller.department} · ID {seller.studentId}
                        </div>
                        {seller.email && (
                          <div className="adm-seller-meta text-break">{seller.email}</div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div>
              <div className="adm-comparison-banner">
                <span className="adm-comparison-label">
                  {diff.changedCount} {diff.changedCount === 1 ? 'attribute' : 'attributes'} updated from live version
                </span>
                <div className="adm-comparison-tags">
                  {Object.entries(changedMap)
                    .filter(([, val]) => val)
                    .map(([key]) => (
                      <span key={key} className="adm-diff-state-tag tag-changed">
                        {key}
                      </span>
                    ))}
                </div>
              </div>

              <div className="row g-4 align-items-stretch">
                <div className="col-lg-6 col-12">
                  <div className="adm-compare-col">
                    <div className="adm-stage-label">Current live listing</div>
                    <div className="adm-card-holder mb-3">
                      <ListingCard
                        item={{ ...item, status: 'approved' }}
                        catalogTab="all"
                        photoIndex={photoIdxCurrent}
                        onPrevPhoto={(e) => {
                          e.stopPropagation();
                          setPhotoIdxCurrent((prev) => (prev > 0 ? prev - 1 : currentPhotos.length - 1));
                        }}
                        onNextPhoto={(e) => {
                          e.stopPropagation();
                          setPhotoIdxCurrent((prev) => (prev < currentPhotos.length - 1 ? prev + 1 : 0));
                        }}
                        onSelectPhoto={(_, idx) => setPhotoIdxCurrent(idx)}
                      />
                    </div>
                    <div className="adm-compare-meta-box">
                      <div className="adm-preview-desc-surface mb-2">
                        {item.description || 'No description'}
                      </div>
                      <div className="adm-compare-foot">
                        <span>{seller.name}</span>
                        <span>Live since {submittedDateStr}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="col-lg-6 col-12">
                  <div className="adm-compare-col is-proposed">
                    <div className="adm-stage-label is-proposed">Proposed updates</div>
                    <div className="adm-card-holder mb-3">
                      <ListingCard
                        item={proposedItem}
                        catalogTab="all"
                        photoIndex={photoIdxProposed}
                        onPrevPhoto={(e) => {
                          e.stopPropagation();
                          setPhotoIdxProposed((prev) => (prev > 0 ? prev - 1 : proposedPhotos.length - 1));
                        }}
                        onNextPhoto={(e) => {
                          e.stopPropagation();
                          setPhotoIdxProposed((prev) => (prev < proposedPhotos.length - 1 ? prev + 1 : 0));
                        }}
                        onSelectPhoto={(_, idx) => setPhotoIdxProposed(idx)}
                      />
                    </div>
                    <div className="adm-compare-meta-box">
                      <div className={`adm-preview-desc-surface mb-2 ${changedMap.description ? 'is-changed' : ''}`}>
                        {proposedItem.description || 'No description'}
                      </div>
                      <div className="adm-inspector-thumbs mb-2">
                        {proposedPhotos.map((url, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className={`adm-thumb-btn ${photoIdxProposed === idx ? 'is-selected' : ''}`}
                            onClick={() => {
                              setPhotoIdxProposed(idx);
                              setEnlargedPhoto(url);
                            }}
                            aria-label={`View proposed photo ${idx + 1}`}
                          >
                            <ListingImage
                              src={url}
                              alt={`Proposed ${idx + 1}`}
                              className="adm-thumb-img"
                              fallbackIcon="broken_image"
                              iconSize={16}
                            />
                          </button>
                        ))}
                      </div>
                      <div className="adm-compare-foot">
                        <span>Submitted by {seller.name}</span>
                        <span>Updated {editSubmittedDateStr}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="adm-preview-footer">
          <button
            type="button"
            className="adm-btn adm-btn-outline"
            onClick={onClose}
          >
            Close
          </button>

          {isOwnListing ? (
            <div className="adm-self-guard-note" role="status">
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>shield_lock</span>
              <span>Self-moderation disabled — another campus admin must review your listing.</span>
            </div>
          ) : isPending ? (
            <div className="adm-preview-footer-actions">
              <button
                type="button"
                className="adm-btn adm-btn-danger-outline"
                onClick={() => onReject(item)}
                id="admin-preview-reject-btn"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                <span>{isEdit ? 'Reject Edits' : 'Reject Listing'}</span>
              </button>

              <button
                type="button"
                className="adm-btn adm-btn-success"
                onClick={() => onApprove(item)}
                id="admin-preview-approve-btn"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>check</span>
                <span>{isEdit ? 'Apply & Approve' : 'Approve & Publish'}</span>
              </button>
            </div>
          ) : null}
        </div>

        {enlargedPhoto && (
          <div
            className="adm-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Enlarged photograph preview"
            onClick={() => setEnlargedPhoto(null)}
          >
            <div className="adm-lightbox-stage" onClick={(e) => e.stopPropagation()}>
              <ListingImage
                src={enlargedPhoto}
                alt="Enlarged preview"
                className="adm-lightbox-img"
                fallbackIcon="broken_image"
                iconSize={48}
              />
              <button
                type="button"
                className="adm-lightbox-close"
                onClick={() => setEnlargedPhoto(null)}
                aria-label="Close enlarged photo"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
