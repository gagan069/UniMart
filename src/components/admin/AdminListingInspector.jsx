import React, { useState, useEffect, useRef } from 'react';
import ListingImage from '../ListingImage.jsx';
import AdminEditDiffViewer from './AdminEditDiffViewer.jsx';
import {
  computeListingDiff,
  formatAdminTimestamp,
  getListingPhotos,
  isBooksCategory,
  resolveListingSellerMeta
} from '../../lib/adminReviewUtils.js';
import { CATEGORY_THEME_MAP, resolveCategoryId, formatListingPrice } from '../../lib/constants.js';

export default function AdminListingInspector({
  item,
  isOwnListing = false,
  isModerating = false,
  onClose,
  onExpandPreview,
  onApprove,
  onReject,
  onRemove
}) {
  const [activePhotoIdx, setActivePhotoIdx] = useState(0);
  const [enlargedPhoto, setEnlargedPhoto] = useState(null);
  const closeBtnRef = useRef(null);

  useEffect(() => {
    if (!enlargedPhoto) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setEnlargedPhoto(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enlargedPhoto]);

  if (!item) return null;

  const isEdit = Boolean(item.hasPendingEdit);
  const isPending = item.status === 'pending' || isEdit;
  const photos = getListingPhotos(item);
  const safePhotoIdx = photos.length > 0 ? Math.min(activePhotoIdx, photos.length - 1) : 0;
  const primaryImg = photos[safePhotoIdx] || null;

  const seller = resolveListingSellerMeta(item);
  const diff = isEdit ? computeListingDiff(item) : null;
  const themeClass = CATEGORY_THEME_MAP[resolveCategoryId(item)] || 'theme-academic';
  const proposedPrice =
    isEdit && item.pendingEdit?.price !== undefined && Number(item.pendingEdit.price) !== Number(item.price)
      ? Number(item.pendingEdit.price)
      : null;

  const statusMeta =
    item.status === 'pending'
      ? { label: 'Pending review', cls: 'badge-pending', icon: 'schedule' }
      : isEdit
      ? { label: 'Edit pending', cls: 'badge-pending', icon: 'edit_note' }
      : item.status === 'rejected'
      ? { label: 'Rejected', cls: 'badge-rejected', icon: 'cancel' }
      : item.status === 'sold'
      ? { label: 'Sold', cls: 'badge-sold', icon: 'sell' }
      : { label: 'Approved', cls: 'badge-approved', icon: 'check_circle' };

  return (
    <aside
      className={`adm-inspector ${themeClass}`}
      aria-label={`Listing inspector for ${item.title}`}
      id="admin-listing-inspector"
    >
      <div className="adm-inspector-header">
        <div className="adm-inspector-head-meta">
          <div className="adm-inspector-kicker">
            <span className="adm-mono-id">#{item.id}</span>
            <span className={`adm-status-chip ${statusMeta.cls}`}>
              <span className="material-symbols-outlined" style={{ fontSize: '13px' }} aria-hidden="true">
                {statusMeta.icon}
              </span>
              <span>{statusMeta.label}</span>
            </span>
          </div>
          <h3 className="adm-inspector-title">{item.title}</h3>
        </div>

        <div className="adm-inspector-head-actions">
          <button
            type="button"
            className="adm-icon-btn"
            onClick={() => onExpandPreview(item)}
            title={isEdit ? 'Open side-by-side card comparison modal' : 'Open full preview modal'}
            aria-label="Open full preview modal"
            id="admin-inspector-expand-btn"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>open_in_full</span>
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="adm-icon-btn"
            onClick={onClose}
            title="Close inspector"
            aria-label="Close inspector"
            id="admin-inspector-close-btn"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
          </button>
        </div>
      </div>

      <div className="adm-inspector-body">
        {/* Primary Photograph + Switcher */}
        <div className="adm-inspector-media">
          <div className="adm-inspector-photo-stage">
            <ListingImage
              src={primaryImg}
              alt={item.title}
              className="adm-inspector-main-img"
              fallbackIcon={item.icon || 'storefront'}
              iconSize={36}
            />
            {primaryImg && (
              <button
                type="button"
                className="adm-photo-zoom-btn"
                onClick={() => setEnlargedPhoto(primaryImg)}
                aria-label="Enlarge product image"
                title="Inspect full image"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>zoom_in</span>
              </button>
            )}
            {photos.length > 1 && (
              <div className="adm-photo-nav-bar">
                <button
                  type="button"
                  className="adm-photo-step-btn"
                  onClick={() => setActivePhotoIdx((safePhotoIdx - 1 + photos.length) % photos.length)}
                  aria-label="Previous photograph"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>chevron_left</span>
                </button>
                <span className="adm-photo-counter">{safePhotoIdx + 1} / {photos.length}</span>
                <button
                  type="button"
                  className="adm-photo-step-btn"
                  onClick={() => setActivePhotoIdx((safePhotoIdx + 1) % photos.length)}
                  aria-label="Next photograph"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>chevron_right</span>
                </button>
              </div>
            )}
          </div>

          {photos.length > 1 && (
            <div className="adm-inspector-thumbs" role="group" aria-label="Listing thumbnails">
              {photos.map((url, idx) => (
                <button
                  key={`${url}-${idx}`}
                  type="button"
                  className={`adm-thumb-btn ${idx === safePhotoIdx ? 'is-selected' : ''}`}
                  onClick={() => setActivePhotoIdx(idx)}
                  aria-label={`Select photo ${idx + 1}`}
                  aria-current={idx === safePhotoIdx ? 'true' : undefined}
                >
                  <ListingImage
                    src={url}
                    alt={`${item.title} photo ${idx + 1}`}
                    className="adm-thumb-img"
                    fallbackIcon="broken_image"
                    iconSize={16}
                  />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Pricing Block */}
        <div className="adm-inspector-price-band">
          <div>
            <span className="adm-field-label">Listed price</span>
            <div className="adm-price-display">
              <span className="adm-price-main">
                {formatListingPrice(item.price)}
              </span>
              {item.origPrice && Number(item.origPrice) > Number(item.price) && (
                <span className="adm-price-orig">₹{Number(item.origPrice).toLocaleString('en-IN')}</span>
              )}
            </div>
          </div>
          {proposedPrice !== null && (
            <div className="adm-price-proposed-box">
              <span className="adm-field-label">Proposed update</span>
              <span className="adm-price-proposed">₹{proposedPrice.toLocaleString('en-IN')}</span>
            </div>
          )}
        </div>

        {/* Structured Details */}
        <dl className="adm-spec-grid">
          <div className="adm-spec-cell">
            <dt>Category</dt>
            <dd>
              {item.category}
              {item.subcategory ? ` · ${item.subcategory}` : ''}
            </dd>
          </div>
          <div className="adm-spec-cell">
            <dt>Condition</dt>
            <dd>{item.condition || 'Good'}</dd>
          </div>
          <div className="adm-spec-cell">
            <dt>Campus meetup</dt>
            <dd>{item.notes || 'Library Entrance'}</dd>
          </div>
          <div className="adm-spec-cell">
            <dt>Submitted</dt>
            <dd>{formatAdminTimestamp(isEdit ? item.pendingEditCreatedAt || item.created_at : item.created_at)}</dd>
          </div>
          {isBooksCategory(item.category_id, item.category) && (
            <div className="adm-spec-cell adm-spec-span-2">
              <dt>Study notes</dt>
              <dd>{item.hasNotes || item.has_notes ? 'Handwritten notes included' : 'Not included'}</dd>
            </div>
          )}
        </dl>

        {/* Description */}
        <div className="adm-inspector-section">
          <h4 className="adm-section-subhead">Seller description</h4>
          <p className="adm-inspector-desc">
            {item.description ? item.description : 'No additional description provided.'}
          </p>
        </div>

        {/* Seller Identity (factual attributes only) */}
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

        {/* Pending Edit Summary inside Inspector */}
        {isEdit && diff && (
          <div className="adm-inspector-section">
            <AdminEditDiffViewer item={item} compact />
          </div>
        )}
      </div>

      {/* Stable Moderation Footer */}
      <div className="adm-inspector-footer">
        {isOwnListing ? (
          <div className="adm-self-guard-note" role="status">
            <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>shield_lock</span>
            <span>Your listing — self-moderation disabled. Another campus admin must review it.</span>
          </div>
        ) : isPending ? (
          <>
            <button
              type="button"
              className="adm-btn adm-btn-danger-outline"
              disabled={isModerating}
              onClick={() => onReject(item)}
              id="admin-preview-reject-btn"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
              <span>{isEdit ? 'Reject Edits' : 'Reject'}</span>
            </button>
            <button
              type="button"
              className="adm-btn adm-btn-success"
              disabled={isModerating}
              onClick={() => onApprove(item)}
              id="admin-preview-approve-btn"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>check</span>
              <span>{isEdit ? 'Apply & Approve' : 'Approve & Publish'}</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="adm-btn adm-btn-outline"
              onClick={() => onExpandPreview(item)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>visibility</span>
              <span>Full Preview</span>
            </button>
            <button
              type="button"
              className="adm-btn adm-btn-danger-outline"
              disabled={isModerating}
              onClick={() => onRemove(item)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>delete</span>
              <span>Delete</span>
            </button>
          </>
        )}
      </div>

      {/* Photo Enlargement Lightbox */}
      {enlargedPhoto && (
        <div
          className="adm-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Enlarged listing photograph"
          onClick={() => setEnlargedPhoto(null)}
        >
          <div className="adm-lightbox-stage" onClick={(e) => e.stopPropagation()}>
            <ListingImage
              src={enlargedPhoto}
              alt={item.title}
              className="adm-lightbox-img"
              fallbackIcon="broken_image"
              iconSize={48}
            />
            <button
              type="button"
              className="adm-lightbox-close"
              onClick={() => setEnlargedPhoto(null)}
              aria-label="Close enlarged photograph"
            >
              <span className="material-symbols-outlined">close</span>
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
