import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../hooks/useFocusTrap.js';
import {
  LISTING_REPORT_REASON_OPTIONS,
  SELLER_REPORT_REASON_OPTIONS,
  trustApi
} from '../api/trustApi.js';

export default function ReportModal({
  isOpen,
  onClose,
  type = 'listing',
  targetListingId = null,
  targetTitle = null,
  targetSellerId = null,
  targetSellerName = null,
  conversationId = null,
  user,
  onSubmitted
}) {
  const options = type === 'seller' ? SELLER_REPORT_REASON_OPTIONS : LISTING_REPORT_REASON_OPTIONS;
  const [reasonCategory, setReasonCategory] = useState(options[0].value);
  const [explanation, setExplanation] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [prevResetKey, setPrevResetKey] = useState('');
  const dialogRef = useRef(null);

  const resetKey = `${isOpen}:${type}:${targetListingId}:${targetSellerId}`;
  if (isOpen && resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setReasonCategory(options[0].value);
    setExplanation('');
    setError('');
    setSuccessMsg('');
    setSubmitting(false);
  }

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !submitting) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, submitting, onClose]);

  useFocusTrap(dialogRef, isOpen);

  if (!isOpen) return null;

  const trimmedLen = explanation.trim().length;
  const isSellerReport = type === 'seller';

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (trimmedLen < 10 || trimmedLen > 1000) {
      setError('Please provide an explanation between 10 and 1,000 characters.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await trustApi.submitReport(user, {
        type,
        ...(isSellerReport
          ? {
              targetSellerId,
              targetSellerName,
              ...(conversationId ? { conversationId } : {})
            }
          : {
              targetListingId,
              targetTitle,
              targetSellerName
            }),
        reasonCategory,
        explanation: explanation.trim()
      });
      setSuccessMsg(res.message || 'Report submitted for campus administration review.');
      onSubmitted?.(res.report);
    } catch (err) {
      setError(err?.message || 'Unable to submit report right now.');
    } finally {
      setSubmitting(false);
    }
  };

  const modalContent = (
    <div
      className="unimart-listing-modal-backdrop"
      style={{ zIndex: 1090 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      role="presentation"
    >
      <div
        ref={dialogRef}
        className="card border-0 shadow-lg rounded-4 p-4"
        style={{ maxWidth: '480px', width: '100%' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="unimart-report-modal-title"
      >
        <div className="d-flex align-items-center justify-content-between mb-3">
          <div className="d-flex align-items-center gap-2">
            <span className="material-symbols-outlined text-danger" aria-hidden="true">flag</span>
            <h2 id="unimart-report-modal-title" className="h6 fw-bold mb-0">
              {isSellerReport ? 'Report Seller' : 'Report Listing'}
            </h2>
          </div>
          <button
            type="button"
            className="btn-close"
            aria-label="Close report dialog"
            disabled={submitting}
            onClick={onClose}
          />
        </div>

        <div className="rounded-3 p-2 px-3 mb-3 bg-body-tertiary border small">
          <div className="text-muted" style={{ fontSize: '0.72rem' }}>
            {isSellerReport ? 'Reported Account' : 'Reported Listing'}
          </div>
          <div className="fw-semibold text-truncate">
            {isSellerReport ? (targetSellerName || 'Campus Seller') : (targetTitle || `Listing #${targetListingId}`)}
          </div>
        </div>

        {successMsg ? (
          <div>
            <div className="alert alert-success small mb-3" role="status">
              {successMsg}
            </div>
            <p className="small text-muted mb-3">
              Campus administrators will review your report privately. Your identity is not shared with the reported seller.
            </p>
            <div className="d-flex justify-content-end">
              <button type="button" className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit}>
            <div className="mb-3">
              <label htmlFor="report-reason-select" className="form-label small fw-semibold">
                Reason category <span className="text-danger">*</span>
              </label>
              <select
                id="report-reason-select"
                className="form-select form-select-sm rounded-3"
                value={reasonCategory}
                onChange={(e) => setReasonCategory(e.target.value)}
                disabled={submitting}
              >
                {options.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="mb-3">
              <div className="d-flex justify-content-between align-items-center mb-1">
                <label htmlFor="report-explanation-input" className="form-label small fw-semibold mb-0">
                  Explanation <span className="text-danger">*</span>
                </label>
                <span className="text-muted" style={{ fontSize: '0.72rem' }}>
                  {trimmedLen}/1000
                </span>
              </div>
              <textarea
                id="report-explanation-input"
                className="form-control form-control-sm rounded-3"
                rows={4}
                maxLength={1000}
                placeholder="Describe what happened or why this violates campus marketplace guidelines (10–1,000 characters)..."
                value={explanation}
                onChange={(e) => {
                  setExplanation(e.target.value);
                  if (error) setError('');
                }}
                disabled={submitting}
                required
              />
            </div>

            {error && (
              <div className="alert alert-danger py-2 px-3 small mb-3" role="alert">
                {error}
              </div>
            )}

            <div className="d-flex justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                disabled={submitting}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                id="report-submit-btn"
                className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold"
                disabled={submitting}
              >
                {submitting ? 'Submitting...' : 'Submit Report'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
