import React from 'react';
import ListingImage from '../ListingImage.jsx';
import { formatListingPrice } from '../../lib/constants.js';

export default function Step2Photos({
  formData,
  formErrors,
  selectedCategoryObj,
  isEditing,
  setCurrentStep,
  fileInputRef,
  handlePhotoFiles,
  handleRetryPhoto,
  photoItems = [],
  isDragging,
  setIsDragging,
  handleMovePhoto,
  handleRemovePhoto,
  handlePublishListing,
  isSubmitting = false,
  isWaitingForUploads = false,
  submitError = ''
}) {
  const displayItems =
    Array.isArray(photoItems) && photoItems.length === formData.photos.length
      ? photoItems
      : formData.photos.map((photo, idx) => ({
          localId: `fallback_${idx}`,
          previewUrl: photo,
          status: 'existing',
          error: ''
        }));
  return (
    <div>
      {/* Step 2 Form */}
      <form onSubmit={handlePublishListing} noValidate>
        {/* Summary Review Strip */}
        <div className="unimart-review-summary-card d-flex justify-content-between align-items-center mb-3 gap-2">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="fw-bold text-truncate" style={{ fontSize: '0.92rem' }}>
              {formData.title || 'Untitled Item'}
            </div>
            <div className="small text-muted d-flex align-items-center flex-wrap gap-1 mt-1">
              <span className="badge bg-light text-dark border rounded-pill px-2 py-0.5">
                {selectedCategoryObj?.name || 'Category'}
              </span>
              <span>•</span>
              <span className="fw-bold text-success">{formatListingPrice(formData.price)}</span>
              <span>•</span>
              <span>{formData.condition}</span>
              <span>•</span>
              <span className="text-break">📍 {formData.meetupSpot === 'Other' ? formData.customMeetupSpot : formData.meetupSpot}</span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-link text-decoration-none fw-semibold p-0 text-muted flex-shrink-0"
            disabled={isSubmitting}
            onClick={() => setCurrentStep(1)}
            title="Edit item details"
          >
            Edit Details
          </button>
        </div>

        {/* Dropzone */}
        <div className="mb-3">
          <label className="form-label small fw-semibold d-flex justify-content-between align-items-center mb-1">
            <span>Item Photos <span className="unimart-req-asterisk">*</span></span>
            <span className="text-muted small">{formData.photos.length} / 4 photos added</span>
          </label>

          <input
            type="file"
            ref={fileInputRef}
            className="d-none"
            multiple
            accept="image/*"
            onChange={(e) => handlePhotoFiles(e.target.files)}
          />

          <button
            type="button"
            className={`unimart-photo-dropzone w-100 text-center ${isDragging ? 'dragging' : ''}`}
            onClick={() => fileInputRef.current && fileInputRef.current.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setIsDragging(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              handlePhotoFiles(e.dataTransfer.files);
            }}
            aria-label="Upload listing photos by browsing or dropping image files"
          >
            <div className="unimart-dropzone-icon-wrap mb-2">
              <span className="material-symbols-outlined" style={{ fontSize: '36px' }}>
                add_photo_alternate
              </span>
            </div>
            <div className="fw-semibold small mb-1">
              Drag & drop photos here, or <span className="text-decoration-underline" style={{ color: 'var(--unimart-maroon)' }}>browse files</span>
            </div>
            <div className="text-muted" style={{ fontSize: '0.75rem' }}>
              Supports JPG, PNG, WebP (Max 15MB each, auto-compressed, up to 4 photos)
            </div>
          </button>

          {formErrors.photos && (
            <div className="invalid-feedback d-block text-danger small mt-1" role="alert">
              {formErrors.photos}
            </div>
          )}
        </div>

        {/* Photo Previews */}
        {formData.photos.length > 0 && (
          <div className="mb-4">
            <div className="small fw-semibold mb-2">Uploaded Photos ({formData.photos.length}/4) — click arrows to reorder</div>
            <div className="unimart-photo-previews-grid">
              {displayItems.map((item, idx) => {
                const isBusy =
                  item.status === 'queued' || item.status === 'processing' || item.status === 'uploading';
                const isFailed = item.status === 'failed';
                const isUploaded = item.status === 'uploaded';
                return (
                <div key={item.localId || idx} className={`unimart-photo-preview-item ${isFailed ? 'is-failed' : ''}`}>
                  <ListingImage
                    src={item.previewUrl}
                    alt={`Upload ${idx + 1}`}
                    className="unimart-photo-preview-img"
                    fallbackIcon="broken_image"
                    iconSize={26}
                  />
                  {idx === 0 && (
                    <span className="unimart-cover-badge">★ Cover</span>
                  )}

                  {isBusy && (
                    <div className="unimart-photo-status-overlay" role="status" aria-live="polite">
                      <span
                        className="spinner-border spinner-border-sm text-white"
                        aria-hidden="true"
                      ></span>
                      <span className="unimart-photo-status-label">
                        {item.status === 'processing' ? 'Optimizing…' : item.status === 'queued' ? 'Queued…' : 'Uploading…'}
                      </span>
                    </div>
                  )}

                  {isUploaded && (
                    <span
                      className="unimart-photo-status-badge is-uploaded"
                      title="Photo uploaded"
                      aria-label="Photo uploaded"
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>check_circle</span>
                    </span>
                  )}

                  {isFailed && (
                    <div className="unimart-photo-status-overlay is-failed" role="alert">
                      <span className="material-symbols-outlined text-white" style={{ fontSize: '18px' }}>error</span>
                      <span className="unimart-photo-status-label">Upload failed</span>
                      {handleRetryPhoto && (
                        <button
                          type="button"
                          className="unimart-photo-retry-btn"
                          disabled={isSubmitting}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRetryPhoto(item.localId);
                          }}
                          aria-label={`Retry upload for photo ${idx + 1}`}
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}

                  {/* Reorder buttons: move left / move right */}
                  <div className="unimart-photo-reorder-bar">
                    {idx > 0 && (
                      <button
                        type="button"
                        className="unimart-photo-move-btn"
                        disabled={isSubmitting}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMovePhoto(idx, -1);
                        }}
                        title="Move photo left"
                        aria-label="Move photo left"
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>arrow_back</span>
                      </button>
                    )}
                    {idx < displayItems.length - 1 && (
                      <button
                        type="button"
                        className="unimart-photo-move-btn"
                        disabled={isSubmitting}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMovePhoto(idx, 1);
                        }}
                        title="Move photo right"
                        aria-label="Move photo right"
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>arrow_forward</span>
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    className="unimart-photo-remove-btn"
                    disabled={isSubmitting && !isWaitingForUploads}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemovePhoto(idx);
                    }}
                    title="Remove photo"
                    aria-label="Remove photo"
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>close</span>
                  </button>
                </div>
                );
              })}
            </div>
          </div>
        )}

        {submitError && (
          <div className="alert alert-danger py-2 px-3 small rounded-3 mb-3 d-flex align-items-center gap-2" role="alert">
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>error_outline</span>
            <span>{submitError}</span>
          </div>
        )}

        {/* Action Buttons: Back & Publish / Save Changes */}
        <div className="d-flex flex-column-reverse flex-sm-row align-items-stretch align-items-sm-center justify-content-between gap-2 gap-sm-3 pt-2">
          <button
            type="button"
            className="btn btn-outline-secondary rounded-pill px-4 py-2 d-inline-flex align-items-center justify-content-center"
            disabled={isSubmitting}
            onClick={() => setCurrentStep(1)}
          >
            <span className="d-flex align-items-center gap-1">
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_back</span>
              <span>Back to Details</span>
            </span>
          </button>

          <button
            type="submit"
            className="unimart-sell-btn py-2 px-4 justify-content-center flex-grow-1"
            disabled={isSubmitting}
            id="save-changes-btn"
          >
            {isSubmitting ? (
              <>
                <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>
                <span>
                  {isWaitingForUploads
                    ? 'Finishing photo upload…'
                    : isEditing
                    ? 'Saving Changes...'
                    : 'Publishing...'}
                </span>
              </>
            ) : (
              <>
                <span>{isEditing ? 'Save Changes' : 'Publish Item to Campus'}</span>
                <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
                  {isEditing ? 'save' : 'check_circle'}
                </span>
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
