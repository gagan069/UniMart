import React, { useEffect, useRef } from 'react';

/**
 * Architectural confirmation dialog for Admin moderation actions
 * (Approve, Reject, Delete, and Reset Demo Data).
 */
export default function AdminConfirmModal({
  isOpen,
  type,
  item,
  isProcessing = false,
  onConfirm,
  onCancel
}) {
  const cancelBtnRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    const opener = document.activeElement;
    document.body.style.overflow = 'hidden';

    const focusTimer = setTimeout(() => {
      cancelBtnRef.current?.focus();
    }, 10);

    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !isProcessing) onCancel();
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
  }, [isOpen, onCancel, isProcessing]);

  if (!isOpen || !item) return null;

  const isEdit = Boolean(item.hasPendingEdit);

  let icon = 'check_circle';
  let title = 'Approve listing';
  let message = `Approve "${item.title}"? It will be published immediately to the campus marketplace.`;
  let confirmBtnText = 'Approve & Publish';
  let tone = 'tone-approve';
  let confirmVariant = 'adm-btn-primary';

  if (type === 'approve') {
    if (isEdit) {
      title = 'Approve proposed edits';
      message = `Apply proposed updates to "${item.title}"? The live listing will reflect these changes immediately.`;
      confirmBtnText = 'Apply & Approve';
    } else {
      title = 'Approve new listing';
      confirmBtnText = 'Approve & Publish';
    }
  } else if (type === 'reject') {
    icon = isEdit ? 'rule' : 'block';
    tone = 'tone-warn';
    confirmVariant = 'adm-btn-warn';
    if (isEdit) {
      title = 'Reject proposed edits';
      message = `Reject pending edits for "${item.title}"? The existing live listing will remain unchanged.`;
      confirmBtnText = 'Reject Edits';
    } else {
      title = 'Reject new listing';
      message = `Reject "${item.title}"? The seller will see Rejected status in My Listings and may revise and resubmit.`;
      confirmBtnText = 'Reject Listing';
    }
  } else if (type === 'remove') {
    icon = 'delete';
    tone = 'tone-danger';
    confirmVariant = 'adm-btn-danger';
    title = 'Delete listing';
    message = `Permanently delete "${item.title}" from UniMart? This action cannot be undone.`;
    confirmBtnText = 'Delete Listing';
  } else if (type === 'reset_data') {
    icon = 'restart_alt';
    tone = 'tone-danger';
    confirmVariant = 'adm-btn-danger';
    title = 'Reset demo data';
    message =
      'Restore all demo marketplace listings, approvals, and chat threads to factory defaults? Test additions and edits will be cleared.';
    confirmBtnText = 'Reset Everything';
  }

  return (
    <div
      className="adm-modal-backdrop"
      onClick={() => {
        if (!isProcessing) onCancel();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-confirm-title"
    >
      <div className="adm-modal-card adm-confirm-card" onClick={(e) => e.stopPropagation()}>
        <div className="adm-confirm-top">
          <div className={`adm-confirm-icon ${tone}`} aria-hidden="true">
            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>{icon}</span>
          </div>
          <button
            type="button"
            className="adm-icon-btn"
            disabled={isProcessing}
            onClick={onCancel}
            aria-label="Close confirmation dialog"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
          </button>
        </div>

        <h3 id="admin-confirm-title" className="adm-confirm-title">
          {title}
        </h3>
        <p className="adm-confirm-message">{message}</p>

        <div className="adm-confirm-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="adm-btn adm-btn-outline"
            disabled={isProcessing}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`adm-btn ${confirmVariant}`}
            disabled={isProcessing}
            onClick={() => onConfirm(item)}
            id="admin-modal-confirm-btn"
          >
            {isProcessing && (
              <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true" />
            )}
            <span>{isProcessing ? 'Processing...' : confirmBtnText}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
