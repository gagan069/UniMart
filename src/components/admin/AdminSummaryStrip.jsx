import React, { memo } from 'react';

const AdminSummaryStrip = memo(function AdminSummaryStrip({
  totalCount,
  pendingCount,
  pendingNewCount,
  pendingEditCount,
  approvedCount,
  rejectedCount,
  soldCount,
  openReportsCount = 0,
  unreviewedFeedbackCount = 0,
  totalMarketValue,
  isLoading,
  onSelectStatus,
  onSelectView
}) {
  if (isLoading && totalCount === 0) {
    return (
      <section className="adm-summary-band adm-summary-loading" aria-label="Catalog metrics loading">
        <div className="adm-summary-placeholder">Loading campus catalog summary...</div>
      </section>
    );
  }

  const safeTotal = Math.max(totalCount, 1);
  const pctApproved = (approvedCount / safeTotal) * 100;
  const pctPending = (pendingCount / safeTotal) * 100;
  const pctRejected = (rejectedCount / safeTotal) * 100;
  const pctSold = (soldCount / safeTotal) * 100;

  return (
    <section className="adm-summary-band" aria-label="Listing moderation summary">
      <div className="adm-metrics-grid">
        <button
          type="button"
          className={`adm-metric-cell metric-pending adm-metric-priority ${pendingCount > 0 ? 'has-pending' : ''}`}
          onClick={() => onSelectStatus('Pending')}
        >
          <span className="adm-metric-label">Needs review</span>
          <span className="adm-metric-value-row">
            <span className="adm-metric-value">{pendingCount}</span>
            {pendingCount > 0 && (
              <span className="adm-metric-sub">
                {pendingNewCount} new · {pendingEditCount} edit
              </span>
            )}
          </span>
        </button>

        <button
          type="button"
          className="adm-metric-cell metric-total"
          onClick={() => onSelectStatus('All')}
        >
          <span className="adm-metric-label">Total listings</span>
          <span className="adm-metric-value">{totalCount}</span>
        </button>

        <button
          type="button"
          className="adm-metric-cell metric-approved"
          onClick={() => onSelectStatus('Approved')}
        >
          <span className="adm-metric-label">Approved</span>
          <span className="adm-metric-value">{approvedCount}</span>
        </button>

        <button
          type="button"
          className="adm-metric-cell metric-rejected"
          onClick={() => onSelectStatus('Rejected')}
        >
          <span className="adm-metric-label">Rejected</span>
          <span className="adm-metric-value">{rejectedCount}</span>
        </button>

        <button
          type="button"
          className="adm-metric-cell metric-sold"
          onClick={() => onSelectStatus('Sold')}
        >
          <span className="adm-metric-label">Sold</span>
          <span className="adm-metric-value">{soldCount}</span>
        </button>

        <div className="adm-metric-cell metric-value adm-metric-static">
          <span className="adm-metric-label">Approved value</span>
          <span className="adm-metric-value">₹{totalMarketValue.toLocaleString('en-IN')}</span>
        </div>

        <button
          type="button"
          className={`adm-metric-cell ${openReportsCount > 0 ? 'metric-rejected' : ''}`}
          onClick={() => onSelectView?.('reports')}
        >
          <span className="adm-metric-label">Open reports</span>
          <span className="adm-metric-value">{openReportsCount}</span>
        </button>

        <button
          type="button"
          className={`adm-metric-cell ${unreviewedFeedbackCount > 0 ? 'metric-pending' : ''}`}
          onClick={() => onSelectView?.('feedback')}
        >
          <span className="adm-metric-label">New feedback</span>
          <span className="adm-metric-value">{unreviewedFeedbackCount}</span>
        </button>
      </div>

      {totalCount > 0 && (
        <div
          className="adm-distribution-bar"
          role="img"
          aria-label={`Catalog distribution: ${approvedCount} approved, ${pendingCount} pending, ${rejectedCount} rejected, ${soldCount} sold`}
        >
          {pctApproved > 0 && <span className="adm-dist-seg seg-approved" style={{ width: `${pctApproved}%` }} />}
          {pctPending > 0 && <span className="adm-dist-seg seg-pending" style={{ width: `${pctPending}%` }} />}
          {pctRejected > 0 && <span className="adm-dist-seg seg-rejected" style={{ width: `${pctRejected}%` }} />}
          {pctSold > 0 && <span className="adm-dist-seg seg-sold" style={{ width: `${pctSold}%` }} />}
        </div>
      )}
    </section>
  );
});

export default AdminSummaryStrip;
