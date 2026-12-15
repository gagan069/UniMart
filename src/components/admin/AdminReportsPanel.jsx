import React, { useCallback, useEffect, useState } from 'react';
import {
  LISTING_REPORT_REASON_OPTIONS,
  SELLER_REPORT_REASON_OPTIONS,
  trustApi
} from '../../api/trustApi.js';
import { formatAdminTimestamp } from '../../lib/adminReviewUtils.js';
import Pagination from '../Pagination.jsx';

const REASON_LABELS = Object.fromEntries(
  [...LISTING_REPORT_REASON_OPTIONS, ...SELLER_REPORT_REASON_OPTIONS].map((o) => [o.value, o.label])
);

export default function AdminReportsPanel({ user, refreshNonce, showToast, onOpenListingInCatalog, onCountersChanged }) {
  const [typeFilter, setTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [reasonFilter, setReasonFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [state, setState] = useState({
    items: [],
    counts: { open: 0, under_review: 0, resolved: 0, dismissed: 0 },
    pagination: { page: 1, pageSize: 15, total: 0, totalPages: 1 },
    loading: true,
    error: null
  });
  const [activeActionReport, setActiveActionReport] = useState(null);
  const [actionStatus, setActionStatus] = useState('resolved');
  const [resolutionNote, setResolutionNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadReports = useCallback(async (signal) => {
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const res = await trustApi.adminListReports({
        type: typeFilter,
        status: statusFilter,
        reasonCategory: reasonFilter,
        page,
        pageSize: 15,
        signal
      });
      setState({
        items: res.items || [],
        counts: res.counts || { open: 0, under_review: 0, resolved: 0, dismissed: 0 },
        pagination: res.pagination || { page: 1, pageSize: 15, total: 0, totalPages: 1 },
        loading: false,
        error: null
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      setState((prev) => ({ ...prev, loading: false, error: err?.message || 'Unable to load reports.' }));
    }
  }, [typeFilter, statusFilter, reasonFilter, page]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve().then(() => loadReports(controller.signal));
    return () => controller.abort();
  }, [loadReports, refreshNonce]);

  const handleTransition = async (report, nextStatus, noteText = '') => {
    setSubmitting(true);
    try {
      const res = await trustApi.adminUpdateReport(report.id, {
        status: nextStatus,
        expectedVersion: report.version || 1,
        resolutionNote: noteText
      });
      showToast?.({ type: 'success', text: res.message || 'Report status updated.' });
      setActiveActionReport(null);
      setResolutionNote('');
      await loadReports();
      onCountersChanged?.();
    } catch (err) {
      showToast?.({ type: 'error', text: err?.message || 'Unable to update report status.' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="adm-panel" id="admin-reports-section" aria-labelledby="admin-reports-heading">
      <div className="adm-panel-header">
        <div className="adm-panel-title-group">
          <h2 id="admin-reports-heading" className="adm-panel-title">Trust &amp; Safety Reports</h2>
          <span className="adm-count-pill">
            {state.counts.open} open · {state.counts.under_review} reviewing · {state.counts.resolved} resolved · {state.counts.dismissed} dismissed
          </span>
        </div>

        <div className="d-flex flex-wrap gap-2">
          <select
            className="adm-select"
            aria-label="Filter by report type"
            value={typeFilter}
            onChange={(e) => { setTypeFilter(e.target.value); setPage(1); }}
          >
            <option value="all">All types</option>
            <option value="listing">Listing reports</option>
            <option value="seller">Seller reports</option>
          </select>

          <select
            className="adm-select"
            aria-label="Filter by report status"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
          >
            <option value="all">All statuses</option>
            <option value="open">Open</option>
            <option value="under_review">Under review</option>
            <option value="resolved">Resolved</option>
            <option value="dismissed">Dismissed</option>
          </select>

          <select
            className="adm-select"
            aria-label="Filter by reason"
            value={reasonFilter}
            onChange={(e) => { setReasonFilter(e.target.value); setPage(1); }}
          >
            <option value="all">All reasons</option>
            {Object.entries(REASON_LABELS).map(([k, lbl]) => (
              <option key={k} value={k}>{lbl}</option>
            ))}
          </select>
        </div>
      </div>

      {state.loading && state.items.length === 0 ? (
        <div className="adm-state-box">
          <p className="adm-state-desc">Loading reports queue...</p>
        </div>
      ) : state.error ? (
        <div className="adm-state-box">
          <p className="adm-state-desc text-danger">{state.error}</p>
        </div>
      ) : state.items.length === 0 ? (
        <div className="adm-state-box">
          <span className="material-symbols-outlined adm-state-icon is-ok" aria-hidden="true">verified_user</span>
          <h3 className="adm-state-title">No matching reports</h3>
          <p className="adm-state-desc">There are no reports matching your selected filters.</p>
        </div>
      ) : (
        <div className="d-flex flex-column gap-3 p-3">
          {state.items.map((rep) => {
            const isSelfConflict =
              String(rep.reporterUid) === String(user?.id) ||
              String(rep.targetSellerId) === String(user?.id);
            const isFinal = rep.status === 'resolved' || rep.status === 'dismissed';

            return (
              <article key={rep.id} className="p-3 rounded-3 border bg-body-tertiary">
                <div className="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-2">
                  <div className="d-flex align-items-center flex-wrap gap-2">
                    <span className={`adm-status-chip ${rep.type === 'seller' ? 'badge-rejected' : 'badge-pending'}`}>
                      {rep.type === 'seller' ? 'Seller report' : 'Listing report'}
                    </span>
                    <span className="adm-status-chip badge-neutral text-capitalize">
                      {String(rep.status || 'open').replace(/_/g, ' ')}
                    </span>
                    <span className="small fw-semibold">
                      {REASON_LABELS[rep.reasonCategory] || rep.reasonCategory}
                    </span>
                  </div>
                  <span className="small text-muted">{formatAdminTimestamp(rep.createdAt, 'Recent')}</span>
                </div>

                <div className="small mb-2">
                  <div>
                    <strong>Target:</strong>{' '}
                    {rep.targetTitle ? `"${rep.targetTitle}" · ` : ''}
                    {rep.targetSellerName || 'Campus Member'}
                  </div>
                  <div className="text-muted">
                    <strong>Reported by:</strong> {rep.reporterName || 'Student'}
                    {rep.conversationId ? ' · Referenced chat thread' : ''}
                  </div>
                </div>

                <p className="small mb-2 p-2 rounded-2 bg-body border" style={{ whiteSpace: 'pre-wrap' }}>
                  {rep.explanation}
                </p>

                {rep.resolutionNote && (
                  <div className="small text-muted mb-2">
                    <strong>Resolution note ({rep.resolvedByName || 'Admin'}):</strong> {rep.resolutionNote}
                  </div>
                )}

                <div className="d-flex align-items-center flex-wrap gap-2">
                  {rep.targetListingId && onOpenListingInCatalog && (
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm adm-btn-outline"
                      onClick={() => onOpenListingInCatalog(rep.targetListingId)}
                    >
                      Inspect listing
                    </button>
                  )}

                  {isSelfConflict ? (
                    <span className="adm-self-guard-badge">Conflict of interest · locked</span>
                  ) : !isFinal ? (
                    <>
                      {rep.status === 'open' && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-outline"
                          disabled={submitting}
                          onClick={() => handleTransition(rep, 'under_review')}
                        >
                          Mark under review
                        </button>
                      )}
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm adm-btn-success"
                        disabled={submitting}
                        onClick={() => {
                          setActiveActionReport(rep);
                          setActionStatus('resolved');
                          setResolutionNote('');
                        }}
                      >
                        Resolve
                      </button>
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm adm-btn-danger-outline"
                        disabled={submitting}
                        onClick={() => {
                          setActiveActionReport(rep);
                          setActionStatus('dismissed');
                          setResolutionNote('');
                        }}
                      >
                        Dismiss
                      </button>
                    </>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {state.pagination.total > state.pagination.pageSize && (
        <div className="adm-pagination-bar">
          <Pagination
            currentPage={state.pagination.page}
            totalItems={state.pagination.total}
            pageSize={state.pagination.pageSize}
            onPageChange={setPage}
            itemLabel="reports"
            targetScrollId="admin-reports-section"
          />
        </div>
      )}

      {activeActionReport && (
        <div
          className="unimart-listing-modal-backdrop"
          style={{ zIndex: 1090 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !submitting) setActiveActionReport(null);
          }}
          role="presentation"
        >
          <div className="card border-0 shadow-lg rounded-4 p-4" style={{ maxWidth: '440px', width: '100%' }} role="dialog" aria-modal="true">
            <h3 className="h6 fw-bold mb-2">
              {actionStatus === 'resolved' ? 'Resolve Report' : 'Dismiss Report'}
            </h3>
            <p className="small text-muted mb-3">
              Add a brief moderation note explaining why this report is being marked {actionStatus}.
            </p>
            <textarea
              className="form-control form-control-sm rounded-3 mb-3"
              rows={3}
              maxLength={1000}
              placeholder="Moderation note (at least 3 characters)..."
              value={resolutionNote}
              onChange={(e) => setResolutionNote(e.target.value)}
            />
            <div className="d-flex justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                disabled={submitting}
                onClick={() => setActiveActionReport(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold"
                disabled={submitting || resolutionNote.trim().length < 3}
                onClick={() => handleTransition(activeActionReport, actionStatus, resolutionNote.trim())}
              >
                {submitting ? 'Saving...' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
