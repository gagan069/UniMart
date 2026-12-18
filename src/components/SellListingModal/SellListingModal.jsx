import React, { useEffect, useRef, useState, useCallback } from 'react';
import Step1Details from './Step1Details.jsx';

import Step2Photos from './Step2Photos.jsx';
import { useFocusTrap } from '../../hooks/useFocusTrap.js';


function snapshotForm(data) {
  return JSON.stringify({
    title: data?.title || '',
    category_id: data?.category_id || '',
    subcategory_id: data?.subcategory_id || null,
    price: String(data?.price ?? ''),
    origPrice: String(data?.origPrice ?? ''),
    condition: data?.condition || '',
    hasNotes: Boolean(data?.hasNotes),
    meetupSpot: data?.meetupSpot || '',
    customMeetupSpot: data?.customMeetupSpot || '',
    description: data?.description || '',
    photos: Array.isArray(data?.photos) ? data.photos : []
  });
}

export default function SellListingModal({
  isOpen,
  onClose,
  isEditing,
  currentStep,
  setCurrentStep,
  isPublishedSuccess,
  setIsPublishedSuccess,
  editResultType,
  formData,
  setFormData,
  formErrors,
  categories,
  selectedCategoryObj,
  isBooksCategory,
  handleFieldChange,
  handleCategoryChange,
  handleBlur,
  handleNextStep,
  conditionDropdownRef,
  isConditionOpen,
  setIsConditionOpen,
  handleSelectCondition,
  handleMeetupChange,
  resetForm,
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
  const modalBoxRef = useRef(null);
  const [initialSnapshot, setInitialSnapshot] = useState(null);
  const [wasOpen, setWasOpen] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  if (isOpen && !wasOpen) {
    setWasOpen(true);
    setInitialSnapshot(snapshotForm(formData));
    setShowDiscardConfirm(false);
  } else if (!isOpen && wasOpen) {
    setWasOpen(false);
    setInitialSnapshot(null);
    setShowDiscardConfirm(false);
  }

  const isDirty =
    Boolean(isOpen) &&
    !isPublishedSuccess &&
    !isSubmitting &&
    initialSnapshot !== null &&
    snapshotForm(formData) !== initialSnapshot;

  const requestClose = useCallback(() => {
    if (isSubmitting) return;
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    setShowDiscardConfirm(false);
    onClose();
  }, [isSubmitting, isDirty, onClose]);

  useFocusTrap(Boolean(isOpen), modalBoxRef);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (showDiscardConfirm) {
          setShowDiscardConfirm(false);
        } else {
          requestClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, requestClose, showDiscardConfirm]);

  if (!isOpen) return null;

  return (
    <div
      className="unimart-sell-modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={isEditing ? 'Edit Listing' : 'List an Item on UNIMART'}
    >
      <div ref={modalBoxRef} className="unimart-sell-modal-box unimart-sell-modal-box--structured">
        <div className="unimart-sell-modal-header">
          <div className="d-flex align-items-center justify-content-between gap-2 mb-2">
            <div className="d-flex align-items-center gap-2 min-w-0">
              <div className="unimart-logo-badge flex-shrink-0" style={{ width: '32px', height: '32px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isEditing ? 'edit_note' : 'sell'}
                </span>
              </div>
              <h4 className="fw-bold mb-0 text-truncate unimart-sell-modal-title">
                {isEditing ? 'Edit Listing' : 'List an Item on UNIMART'}
              </h4>
            </div>
            <button
              type="button"
              className="unimart-close-btn flex-shrink-0"
              style={{ minWidth: '40px', minHeight: '40px', width: '40px', height: '40px' }}
              onClick={requestClose}
              aria-label="Close listing modal"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
            </button>
          </div>

          <p className="text-muted small mb-2 unimart-sell-modal-subtitle">
            {isEditing
              ? 'Update price, title, description, condition, meetup spot, or photos for your listing.'
              : 'Sell used semester books, handmade crafts, machinery/lab parts, or fragrances on campus.'}
          </p>

          {/* Step Progress Indicator */}
          <div className="unimart-step-indicator-wrapper mb-0">
            <div className="unimart-step-indicator">
              <span className={`unimart-step-pill ${currentStep === 1 ? 'active' : 'inactive'}`}>
                <span className="unimart-step-num">1</span>
                <span>Details</span>
              </span>
              <span className="unimart-step-divider">—</span>
              <span className={`unimart-step-pill ${currentStep === 2 ? 'active' : 'inactive'}`}>
                <span className="unimart-step-num">2</span>
                <span>Photos</span>
              </span>
            </div>
          </div>
        </div>

        <div className="unimart-sell-modal-body">
          {showDiscardConfirm && (
            <div
              className="alert alert-warning d-flex flex-column flex-sm-row align-items-sm-center justify-content-between gap-2 py-2 px-3 mb-3 rounded-3"
              role="alert"
              id="sell-unsaved-warning"
            >
              <div className="small fw-semibold">
                Discard your unsaved listing changes?
              </div>
              <div className="d-flex align-items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                  onClick={() => setShowDiscardConfirm(false)}
                  id="sell-keep-editing-btn"
                >
                  Keep Editing
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger rounded-pill px-3"
                  onClick={() => {
                    setShowDiscardConfirm(false);
                    onClose();
                  }}
                  id="sell-discard-confirm-btn"
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          {currentStep === 1 ? (
          <Step1Details
            formData={formData}
            setFormData={setFormData}
            formErrors={formErrors}
            isEditing={isEditing}
            categories={categories}
            selectedCategoryObj={selectedCategoryObj}
            isBooksCategory={isBooksCategory}
            handleFieldChange={handleFieldChange}
            handleCategoryChange={handleCategoryChange}
            handleBlur={handleBlur}
            handleNextStep={handleNextStep}
            conditionDropdownRef={conditionDropdownRef}
            isConditionOpen={isConditionOpen}
            setIsConditionOpen={setIsConditionOpen}
            handleSelectCondition={handleSelectCondition}
            handleMeetupChange={handleMeetupChange}
          />
        ) : isPublishedSuccess ? (
          editResultType === 'price_only' ? (
            <div className="text-center py-4">
              <div
                className="rounded-circle d-inline-flex align-items-center justify-content-center mb-3"
                style={{ width: '72px', height: '72px', background: 'rgba(16, 185, 129, 0.15)', color: '#059669' }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '40px' }}>check_circle</span>
              </div>
              <h4 className="fw-bold mb-2">Price Updated Successfully!</h4>
              <div className="d-inline-flex align-items-center gap-1 px-3 py-1 rounded-pill mb-3" style={{ background: 'rgba(16, 185, 129, 0.12)', color: '#047857', fontSize: '0.82rem', fontWeight: 600 }}>
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>verified</span>
                <span>Auto-Accepted • Live in Marketplace</span>
              </div>
              <p className="text-muted small mb-4" style={{ maxWidth: '400px', margin: '0 auto' }}>
                The price for <strong>"{formData.title}"</strong> has been updated to <strong>₹{Number(formData.price).toLocaleString('en-IN')}</strong> and remains live for campus buyers.
              </p>
              <div className="d-flex justify-content-center gap-2">
                <button
                  type="button"
                  className="unimart-sell-btn py-2 px-4"
                  onClick={() => {
                    setIsPublishedSuccess(false);
                    onClose();
                    resetForm();
                  }}
                >
                  <span>Done</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="text-center py-4">
              <div
                className="rounded-circle d-inline-flex align-items-center justify-content-center mb-3"
                style={{ width: '72px', height: '72px', background: 'rgba(245, 158, 11, 0.15)', color: '#d97706' }}
              >
                <span className="material-symbols-outlined unimart-timer-pulse" style={{ fontSize: '40px' }}>schedule</span>
              </div>
              <h4 className="fw-bold mb-2">{isEditing ? 'Edits Submitted for Approval!' : 'Item Submitted for Approval!'}</h4>
              <div className="d-inline-flex align-items-center gap-1 px-3 py-1 rounded-pill mb-3" style={{ background: 'rgba(245, 158, 11, 0.12)', color: '#b45309', fontSize: '0.82rem', fontWeight: 600 }}>
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>hourglass_top</span>
                <span>⏳ Waiting for Approval (Sent to Admin Panel)</span>
              </div>
              <p className="text-muted small mb-4" style={{ maxWidth: '400px', margin: '0 auto' }}>
                {isEditing ? (
                  <>
                    Your updated details for <strong>"{formData.title}"</strong> have been sent to the Admin Panel under <em>Pending Approvals</em>. A campus admin will review and approve the changes.
                  </>
                ) : (
                  <>Submitted for review: your item will appear once an admin approves it.</>
                )}
              </p>
              <div className="d-flex justify-content-center gap-2">
                <button
                  type="button"
                  className="unimart-sell-btn py-2 px-4"
                  onClick={() => {
                    setIsPublishedSuccess(false);
                    onClose();
                    resetForm();
                    const catEl = document.getElementById('marketplace-catalog');
                    if (catEl) catEl.scrollIntoView({ behavior: 'smooth' });
                  }}
                >
                  <span>View in Catalog</span>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_forward</span>
                </button>
              </div>
            </div>
          )
        ) : (
          <Step2Photos
            formData={formData}
            formErrors={formErrors}
            selectedCategoryObj={selectedCategoryObj}
            isEditing={isEditing}
            setCurrentStep={setCurrentStep}
            fileInputRef={fileInputRef}
            handlePhotoFiles={handlePhotoFiles}
            handleRetryPhoto={handleRetryPhoto}
            photoItems={photoItems}
            isDragging={isDragging}
            setIsDragging={setIsDragging}
            handleMovePhoto={handleMovePhoto}
            handleRemovePhoto={handleRemovePhoto}
            handlePublishListing={handlePublishListing}
            isSubmitting={isSubmitting}
            isWaitingForUploads={isWaitingForUploads}
            submitError={submitError}
          />
        )}
        </div>
      </div>
    </div>
  );
}
