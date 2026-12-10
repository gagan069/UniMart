import React, { useEffect, useRef, useState } from 'react';
import { IS_DEMO_MODE } from '../../lib/demoMode.js';
import { useFocusTrap } from '../../hooks/useFocusTrap.js';

/**
 * Architectural confirmation dialog for Admin moderation actions
 * (Approve, Reject, Remove, and Reset Demo Data).
 * Requires an explicit moderation reason in Backend Mode for Reject and Remove actions.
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
  const dialogRef = useRef(null);
  const reasonInputRef = useRef(null);

  const requiresReason = !IS_DEMO_MODE && (type === 'reject' || type === 'remove');
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState('');
  const modalResetKey = `${isOpen ? 'open' : 'closed'}_${type || ''}_${item?.id || ''}`;
  const [prevModalResetKey, setPrevModalResetKey] = useState(modalResetKey);
  if (modalResetKey !== prevModalResetKey) {
    setPrevModalResetKey(modalResetKey);
    setReason('');
    setReasonError('');
  }

  useFocusTrap(Boolean(isOpen && item), dialogRef, {
    initialFocusRef: requiresReason ? reasonInputRef : cancelBtnRef
  });

  useEffect(() => {
    if (!isOpen) return undefined;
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
  }, [isOpen, type, item?.id, onCancel, isProcessing]);

  if (!isOpen || !item) return null;

  const isEdit = Boolean(item.hasPendingEdit);

  let icon = 'check_circle';
  let title = 'Approve listing';
  let message = `Approve "${item.title}"? It will be published immediately to the campus marketplace.`;
  let confirmBtnText = 'Approve & Publish';
  let tone = 'tone-approve';
  let confirmVariant = 'adm-btn-success';
  let reasonLabel = 'Moderation reason';
  let reasonPlaceholder = '';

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
      reasonPlaceholder = 'Explain why these proposed edits cannot be accepted (min 5 characters)...';
    } else {
      title = 'Reject new listing';
      message = `Reject "${item.title}"? The seller will see Rejected status in My Listings and may revise and resubmit.`;
      confirmBtnText = 'Reject Listing';
      reasonPlaceholder = 'Explain what the seller should fix before resubmitting (min 5 characters)...';
    }
  } else if (type === 'remove') {
    icon = 'delete';
    tone = 'tone-danger';
    confirmVariant = 'adm-btn-danger';
    title = 'Remove listing';
    message = `Remove "${item.title}" from the UniMart marketplace? This hides the listing immediately and notifies the seller.`;
    confirmBtnText = 'Remove Listing';
    reasonLabel = 'Removal reason';
    reasonPlaceholder = 'Provide a clear reason for administrative removal (min 5 characters)...';
  } else if (type === 'reset_data') {
    icon = 'restart_alt';
    tone = 'tone-danger';
    confirmVariant = 'adm-btn-danger';
    title = 'Reset demo data';
    message =
      'Restore all demo marketplace listings, approvals, and chat threads to factory defaults? Test additions and edits will be cleared.';
    confirmBtnText = 'Reset Everything';
  }

  const handleConfirmClick = () => {
    if (requiresReason) {
      const trimmed = reason.trim();
      if (trimmed.length < 5) {
        setReasonError('Please enter at least 5 characters explaining this decision.');
        reasonInputRef.current?.focus();
        return;
      }
      if (trimmed.length > 500) {
        setReasonError('Reason cannot exceed 500 characters.');
        reasonInputRef.current?.focus();
        return;
      }
      onConfirm(item, trimmed);
      return;
    }
    onConfirm(item, null);
  };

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
      <div ref={dialogRef} className="adm-modal-card adm-confirm-card" onClick={(e) => e.stopPropagation()}>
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

        {requiresReason && (
          <div className="mb-3">
            <label htmlFor="admin-moderation-reason-input" className="form-label small fw-semibold mb-1">
              {reasonLabel} <span className="text-danger">*</span>
            </label>
            <textarea
              ref={reasonInputRef}
              id="admin-moderation-reason-input"
              className={`form-control form-control-sm rounded-3 ${reasonError ? 'is-invalid border-danger' : ''}`}
              rows={3}
              maxLength={500}
              disabled={isProcessing}
              placeholder={reasonPlaceholder}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                if (reasonError) setReasonError('');
              }}
            />
            {reasonError && (
              <div className="invalid-feedback d-block small mt-1" role="alert">
                {reasonError}
              </div>
            )}
          </div>
        )}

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
            onClick={handleConfirmClick}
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
