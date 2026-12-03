import React, { useEffect } from 'react';

/**
 * Reusable modal for admin confirmation actions (Approve, Reject, Remove).
 * Styled consistently with the existing UNIMART sell modal.
 */
export default function AdminConfirmModal({
  isOpen,
  type, // 'approve' | 'reject' | 'remove'
  item,
  isProcessing = false,
  onConfirm,
  onCancel
}) {
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !isProcessing) onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onCancel, isProcessing]);

  if (!isOpen || !item) return null;

  const isEdit = Boolean(item.hasPendingEdit);

  let icon = 'check_circle';
  let title = 'Approve Listing';
  let message = `Approve "${item.title}"? It will go live immediately on the campus marketplace.`;
  let confirmBtnText = 'Approve Listing';
  let confirmBtnClass = 'btn-success';
  let iconClass = 'unimart-confirm-icon-approve';

  if (type === 'approve') {
    iconClass = 'unimart-confirm-icon-approve';
    if (isEdit) {
      title = 'Approve Proposed Edits';
      message = `Apply proposed updates to "${item.title}"? The live listing will be updated immediately.`;
      confirmBtnText = 'Apply & Approve';
    } else {
      title = 'Approve New Listing';
      confirmBtnText = 'Approve & Publish';
    }
  } else if (type === 'reject') {
    icon = isEdit ? 'rule' : 'cancel';
    iconClass = 'unimart-confirm-icon-reject';
    if (isEdit) {
      title = 'Reject Proposed Edits';
      message = `Reject pending edits for "${item.title}"? The live listing will remain untouched with its existing details.`;
      confirmBtnText = 'Reject Edits';
      confirmBtnClass = 'btn-warning text-dark';
    } else {
      title = 'Reject New Listing';
      message = `Reject "${item.title}"? The owner will see it as Rejected in My Listings and can edit it to resubmit.`;
      confirmBtnText = 'Reject Listing';
      confirmBtnClass = 'btn-warning text-dark';
    }
  } else if (type === 'remove') {
    icon = 'delete';
    iconClass = 'unimart-confirm-icon-remove';
    title = 'Delete Listing';
    message = `Are you sure you want to permanently delete "${item.title}"? This cannot be undone.`;
    confirmBtnText = 'Delete Listing';
    confirmBtnClass = 'btn-danger';
  } else if (type === 'reset_data') {
    icon = 'restart_alt';
    iconClass = 'unimart-confirm-icon-reject';
    title = 'Reset Demo Data & Conversations';
    message = 'Reset all marketplace listings, approvals, and chat conversations back to pristine factory demo defaults? All test changes and messages will be cleared.';
    confirmBtnText = 'Reset Everything';
    confirmBtnClass = 'btn-danger';
  }

  return (
    <div
      className="unimart-admin-modal-overlay"
      onClick={() => { if (!isProcessing) onCancel(); }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-confirm-title"
    >
      <div
        className="unimart-admin-modal-box"
        style={{ maxWidth: '440px', padding: '2rem 1.85rem' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="d-flex align-items-center justify-content-between mb-3">
          <div className={`unimart-confirm-icon-bubble ${iconClass}`}>
            <span className="material-symbols-outlined" style={{ fontSize: '24px' }}>
              {icon}
            </span>
          </div>
          <button
            type="button"
            className="unimart-close-btn"
            disabled={isProcessing}
            onClick={onCancel}
            aria-label="Close modal"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
          </button>
        </div>

        <h5 id="admin-confirm-title" className="fw-bold mb-2">
          {title}
        </h5>
        <p className="text-muted small mb-4" style={{ lineHeight: '1.5' }}>
          {message}
        </p>

        <div className="d-flex align-items-center justify-content-end gap-2">
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary rounded-pill px-3.5 py-1.5"
            disabled={isProcessing}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`btn btn-sm ${confirmBtnClass} rounded-pill px-4 py-1.5 fw-semibold shadow-sm d-inline-flex align-items-center gap-2`}
            disabled={isProcessing}
            onClick={() => onConfirm(item)}
            id="admin-modal-confirm-btn"
          >
            {isProcessing && (
              <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>
            )}
            <span>{isProcessing ? 'Processing...' : confirmBtnText}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
