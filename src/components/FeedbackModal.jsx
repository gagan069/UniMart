import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../hooks/useFocusTrap.js';
import { FEEDBACK_CATEGORY_OPTIONS, trustApi } from '../api/trustApi.js';
import { IS_CLOUD_MODE, IS_DEMO_MODE } from '../lib/demoMode.js';

function getViewportCategory() {
  if (typeof window === 'undefined') return 'desktop';
  const w = window.innerWidth;
  if (w < 768) return 'mobile';
  if (w < 1024) return 'tablet';
  return 'desktop';
}

export default function FeedbackModal({ isOpen, onClose, user, onSubmitted }) {
  const [tab, setTab] = useState('new'); // 'new' | 'history'
  const [category, setCategory] = useState(FEEDBACK_CATEGORY_OPTIONS[0].value);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [myItems, setMyItems] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [prevOpen, setPrevOpen] = useState(false);
  const dialogRef = useRef(null);
  const requestKeyRef = useRef(null);

  if (isOpen && !prevOpen) {
    setPrevOpen(true);
    setTab('new');
    setCategory(FEEDBACK_CATEGORY_OPTIONS[0].value);
    setSubject('');
    setBody('');
    setError('');
    setSuccessMsg('');
    setSubmitting(false);
  } else if (!isOpen && prevOpen) {
    setPrevOpen(false);
  }

  useEffect(() => {
    if (!isOpen) return;
    requestKeyRef.current = `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || tab !== 'history' || !user?.id) return undefined;
    let active = true;
    Promise.resolve()
      .then(() => {
        if (active) setHistoryLoading(true);
        return trustApi.getMyFeedback(user);
      })
      .then((res) => {
        if (active) setMyItems(Array.isArray(res?.items) ? res.items : []);
      })
      .catch(() => {
        if (active) setMyItems([]);
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isOpen, tab, user]);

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

  const trimmedLen = body.trim().length;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (trimmedLen < 10 || trimmedLen > 2000) {
      setError('Please enter feedback between 10 and 2,000 characters.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await trustApi.submitFeedback(user, {
        category,
        subject: subject.trim() || null,
        body: body.trim(),
        clientRequestId: requestKeyRef.current,
        context: {
          route: typeof window !== 'undefined' ? window.location.pathname.slice(0, 140) : '/',
          mode: IS_DEMO_MODE ? 'demo' : IS_CLOUD_MODE ? 'cloud' : 'backend',
          viewport: getViewportCategory(),
          version: 'F2'
        }
      });
      setSuccessMsg(res.message || 'Thank you for helping improve UniMart!');
      onSubmitted?.(res.feedback);
    } catch (err) {
      setError(err?.message || 'Unable to submit feedback right now.');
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
        style={{ maxWidth: '500px', width: '100%' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="unimart-feedback-modal-title"
      >
        <div className="d-flex align-items-center justify-content-between mb-3">
          <div className="d-flex align-items-center gap-2">
            <span className="material-symbols-outlined text-danger" aria-hidden="true">rate_review</span>
            <h2 id="unimart-feedback-modal-title" className="h6 fw-bold mb-0">
              Send Website Feedback
            </h2>
          </div>
          <button
            type="button"
            className="btn-close"
            aria-label="Close feedback dialog"
            disabled={submitting}
            onClick={onClose}
          />
        </div>

        <div className="d-flex gap-2 mb-3" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'new'}
            className={`btn btn-sm rounded-pill px-3 ${tab === 'new' ? 'btn-danger fw-semibold' : 'btn-outline-secondary'}`}
            onClick={() => setTab('new')}
          >
            New Feedback
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'history'}
            className={`btn btn-sm rounded-pill px-3 ${tab === 'history' ? 'btn-danger fw-semibold' : 'btn-outline-secondary'}`}
            onClick={() => setTab('history')}
          >
            My Submissions
          </button>
        </div>

        {tab === 'history' ? (
          <div style={{ maxHeight: '340px', overflowY: 'auto' }}>
            {historyLoading ? (
              <div className="small text-muted py-4 text-center">Loading your submissions...</div>
            ) : myItems.length === 0 ? (
              <div className="small text-muted py-4 text-center">You haven&apos;t submitted any website feedback yet.</div>
            ) : (
              <div className="d-flex flex-column gap-2">
                {myItems.map((fb) => (
                  <div key={fb.id} className="p-3 rounded-3 border bg-body-tertiary">
                    <div className="d-flex justify-content-between align-items-center gap-2 mb-1">
                      <span className="badge rounded-pill bg-secondary-subtle text-secondary-emphasis text-capitalize">
                        {String(fb.category || 'general').replace(/_/g, ' ')}
                      </span>
                      <span className="badge rounded-pill bg-light text-dark border text-capitalize">
                        {fb.status}
                      </span>
                    </div>
                    {fb.subject && <div className="fw-semibold small mb-1">{fb.subject}</div>}
                    <p className="small text-muted mb-0" style={{ whiteSpace: 'pre-wrap' }}>{fb.body}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : successMsg ? (
          <div>
            <div className="alert alert-success small mb-3" role="status">
              {successMsg}
            </div>
            <div className="d-flex justify-content-end">
              <button type="button" className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit}>
            <div className="mb-3">
              <label htmlFor="feedback-category-select" className="form-label small fw-semibold">
                Category <span className="text-danger">*</span>
              </label>
              <select
                id="feedback-category-select"
                className="form-select form-select-sm rounded-3"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                disabled={submitting}
              >
                {FEEDBACK_CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="mb-3">
              <label htmlFor="feedback-subject-input" className="form-label small fw-semibold">
                Subject <span className="text-muted fw-normal">(Optional)</span>
              </label>
              <input
                id="feedback-subject-input"
                type="text"
                className="form-control form-control-sm rounded-3"
                maxLength={120}
                placeholder="Short summary..."
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="mb-3">
              <div className="d-flex justify-content-between align-items-center mb-1">
                <label htmlFor="feedback-body-input" className="form-label small fw-semibold mb-0">
                  Feedback <span className="text-danger">*</span>
                </label>
                <span className="text-muted" style={{ fontSize: '0.72rem' }}>
                  {trimmedLen}/2000
                </span>
              </div>
              <textarea
                id="feedback-body-input"
                className="form-control form-control-sm rounded-3"
                rows={4}
                maxLength={2000}
                placeholder="Share a suggestion, bug report, or usability thought (10–2,000 characters)..."
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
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
                id="feedback-submit-btn"
                className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold"
                disabled={submitting}
              >
                {submitting ? 'Sending...' : 'Send Feedback'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
