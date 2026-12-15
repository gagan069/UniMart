import React, { useCallback, useEffect, useState } from 'react';
import { FEEDBACK_CATEGORY_OPTIONS, trustApi } from '../../api/trustApi.js';
import { formatAdminTimestamp } from '../../lib/adminReviewUtils.js';
import Pagination from '../Pagination.jsx';

const CAT_LABELS = Object.fromEntries(FEEDBACK_CATEGORY_OPTIONS.map((o) => [o.value, o.label]));

export default function AdminFeedbackPanel({ refreshNonce, showToast, onCountersChanged }) {
  const [statusFilter, setStatusFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [state, setState] = useState({
    items: [],
    counts: { new: 0, reviewed: 0, resolved: 0, archived: 0 },
    pagination: { page: 1, pageSize: 15, total: 0, totalPages: 1 },
    loading: true,
    error: null
  });
  const [editingFeedback, setEditingFeedback] = useState(null);
  const [nextStatus, setNextStatus] = useState('reviewed');
  const [adminNote, setAdminNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadFeedback = useCallback(async (signal) => {
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const res = await trustApi.adminListFeedback({
        status: statusFilter,
        category: categoryFilter,
        page,
        pageSize: 15,
        signal
      });
      setState({
        items: res.items || [],
        counts: res.counts || { new: 0, reviewed: 0, resolved: 0, archived: 0 },
        pagination: res.pagination || { page: 1, pageSize: 15, total: 0, totalPages: 1 },
        loading: false,
        error: null
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      setState((prev) => ({ ...prev, loading: false, error: err?.message || 'Unable to load feedback.' }));
    }
  }, [statusFilter, categoryFilter, page]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve().then(() => loadFeedback(controller.signal));
    return () => controller.abort();
  }, [loadFeedback, refreshNonce]);

  const handleSave = async () => {
    if (!editingFeedback) return;
    setSubmitting(true);
    try {
      const res = await trustApi.adminUpdateFeedback(editingFeedback.id, {
        status: nextStatus,
        expectedVersion: editingFeedback.version || 1,
        adminNote: adminNote.trim() || null
      });
      showToast?.({ type: 'success', text: res.message || 'Feedback updated.' });
      setEditingFeedback(null);
      await loadFeedback();
      onCountersChanged?.();
    } catch (err) {
      showToast?.({ type: 'error', text: err?.message || 'Unable to update feedback.' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="adm-panel" id="admin-feedback-section" aria-labelledby="admin-feedback-heading">
      <div className="adm-panel-header">
        <div className="adm-panel-title-group">
          <h2 id="admin-feedback-heading" className="adm-panel-title">Website Feedback</h2>
          <span className="adm-count-pill">
            {state.counts.new} new · {state.counts.reviewed} reviewed · {state.counts.resolved} resolved · {state.counts.archived} archived
          </span>
        </div>

        <div className="d-flex flex-wrap gap-2">
          <select
            className="adm-select"
            aria-label="Filter by feedback status"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
          >
            <option value="all">All statuses</option>
            <option value="new">New</option>
            <option value="reviewed">Reviewed</option>
            <option value="resolved">Resolved</option>
            <option value="archived">Archived</option>
          </select>

          <select
            className="adm-select"
            aria-label="Filter by feedback category"
            value={categoryFilter}
            onChange={(e) => { setCategoryFilter(e.target.value); setPage(1); }}
          >
            <option value="all">All categories</option>
            {FEEDBACK_CATEGORY_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>
      </div>

      {state.loading && state.items.length === 0 ? (
        <div className="adm-state-box">
          <p className="adm-state-desc">Loading website feedback...</p>
        </div>
      ) : state.error ? (
        <div className="adm-state-box">
          <p className="adm-state-desc text-danger">{state.error}</p>
        </div>
      ) : state.items.length === 0 ? (
        <div className="adm-state-box">
          <span className="material-symbols-outlined adm-state-icon is-ok" aria-hidden="true">rate_review</span>
          <h3 className="adm-state-title">No matching feedback</h3>
          <p className="adm-state-desc">No student feedback entries match your current filter.</p>
        </div>
      ) : (
        <div className="d-flex flex-column gap-3 p-3">
          {state.items.map((fb) => (
            <article key={fb.id} className="p-3 rounded-3 border bg-body-tertiary">
              <div className="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-2">
                <div className="d-flex align-items-center flex-wrap gap-2">
                  <span className="adm-status-chip badge-neutral">
                    {CAT_LABELS[fb.category] || fb.category}
                  </span>
                  <span className={`adm-status-chip ${fb.status === 'new' ? 'badge-pending' : 'badge-approved'}`}>
                    {fb.status}
                  </span>
                  <span className="small text-muted">by {fb.submitterName || 'Student'}</span>
                </div>
                <span className="small text-muted">{formatAdminTimestamp(fb.createdAt, 'Recent')}</span>
              </div>

              {fb.subject && <h3 className="h6 fw-bold mb-1">{fb.subject}</h3>}
              <p className="small mb-2 p-2 rounded-2 bg-body border" style={{ whiteSpace: 'pre-wrap' }}>
                {fb.body}
              </p>

              {fb.context && (
                <div className="small text-muted mb-2" style={{ fontSize: '0.74rem' }}>
                  Context: {fb.context.route || '/'} · {fb.context.mode || 'web'} · {fb.context.viewport || 'unknown'}
                </div>
              )}

              {fb.adminNote && (
                <div className="small text-muted mb-2">
                  <strong>Admin note ({fb.reviewedByName || 'Admin'}):</strong> {fb.adminNote}
                </div>
              )}

              <div className="d-flex gap-2">
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-outline"
                  onClick={() => {
                    setEditingFeedback(fb);
                    setNextStatus(fb.status === 'new' ? 'reviewed' : fb.status);
                    setAdminNote(fb.adminNote || '');
                  }}
                >
                  Update status / note
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {state.pagination.total > state.pagination.pageSize && (
        <div className="adm-pagination-bar">
          <Pagination
            currentPage={state.pagination.page}
            totalItems={state.pagination.total}
            pageSize={state.pagination.pageSize}
            onPageChange={setPage}
            itemLabel="feedback entries"
            targetScrollId="admin-feedback-section"
          />
        </div>
      )}

      {editingFeedback && (
        <div
          className="unimart-listing-modal-backdrop"
          style={{ zIndex: 1090 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !submitting) setEditingFeedback(null);
          }}
          role="presentation"
        >
          <div className="card border-0 shadow-lg rounded-4 p-4" style={{ maxWidth: '440px', width: '100%' }} role="dialog" aria-modal="true">
            <h3 className="h6 fw-bold mb-3">Review Feedback</h3>
            <div className="mb-3">
              <label className="form-label small fw-semibold">Status</label>
              <select
                className="form-select form-select-sm rounded-3"
                value={nextStatus}
                onChange={(e) => setNextStatus(e.target.value)}
              >
                <option value="new">New</option>
                <option value="reviewed">Reviewed</option>
                <option value="resolved">Resolved</option>
                <option value="archived">Archived</option>
              </select>
            </div>
            <div className="mb-3">
              <label className="form-label small fw-semibold">Internal Note (Optional)</label>
              <textarea
                className="form-control form-control-sm rounded-3"
                rows={3}
                maxLength={1000}
                value={adminNote}
                onChange={(e) => setAdminNote(e.target.value)}
              />
            </div>
            <div className="d-flex justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                disabled={submitting}
                onClick={() => setEditingFeedback(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold"
                disabled={submitting}
                onClick={handleSave}
              >
                {submitting ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
