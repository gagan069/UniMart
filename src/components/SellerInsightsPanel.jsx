import React, { useEffect, useState } from 'react';
import { listingsApi } from '../api/listingsApi.js';
import { isAbortError } from '../api/httpClient.js';

export default function SellerInsightsPanel({ user, myListings = [] }) {
  const [analytics, setAnalytics] = useState({
    overview: null,
    dailyTrend: [],
    listings: [],
    loading: true,
    error: null
  });
  const [showTrend, setShowTrend] = useState(false);

  useEffect(() => {
    if (!user?.id) return undefined;
    const controller = new AbortController();
    listingsApi
      .getSellerAnalytics(user, { myListings, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setAnalytics({
          overview: res.overview || null,
          dailyTrend: Array.isArray(res.dailyTrend) ? res.dailyTrend : [],
          listings: Array.isArray(res.listings) ? res.listings : [],
          loading: false,
          error: null
        });
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setAnalytics((prev) => ({
          ...prev,
          loading: false,
          error: err?.message || 'Unable to load seller analytics.'
        }));
      });
    return () => controller.abort();
  }, [user, myListings]);

  if (!user?.id) return null;

  const ov = analytics.overview || {
    totalListings: myListings.length,
    approvedListings: myListings.filter((i) => i.status === 'approved').length,
    pendingListings: myListings.filter((i) => i.status === 'pending').length,
    rejectedListings: myListings.filter((i) => i.status === 'rejected').length,
    soldListings: myListings.filter((i) => i.status === 'sold').length,
    totalViews: myListings.reduce((s, i) => s + Number(i.viewCount || 0), 0),
    totalWishlistSaves: myListings.reduce((s, i) => s + Number(i.wishlistCount || 0), 0),
    totalEnquiries: myListings.reduce((s, i) => s + Number(i.enquiryCount || 0), 0),
    sellerRatingAvg: 0,
    sellerRatingCount: 0,
    analyticsStartedAt: null,
    dedupWindowHours: 6
  };

  const maxDailyViews = Math.max(1, ...analytics.dailyTrend.map((d) => Number(d.views || 0)));

  return (
    <section
      id="seller-insights-panel"
      className="card border rounded-4 p-3 p-md-4 mb-4 bg-body-tertiary shadow-sm"
      aria-labelledby="seller-insights-heading"
    >
      <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
        <div>
          <h4 id="seller-insights-heading" className="h6 fw-bold mb-0 d-flex align-items-center gap-2">
            <span className="material-symbols-outlined" style={{ fontSize: '20px', color: 'var(--unimart-brand, #70182c)' }}>
              analytics
            </span>
            <span>Seller Insights &amp; Listing Overview</span>
          </h4>
          <p className="text-muted mb-0 mt-1" style={{ fontSize: '0.75rem' }}>
            {ov.analyticsStartedAt
              ? `Recorded analytics active since ${ov.analyticsStartedAt} · Seller views & admin previews excluded (${ov.dedupWindowHours || 6}h dedup)`
              : 'Live listing counts, saves, and enquiries'}
          </p>
        </div>

        {analytics.dailyTrend.length > 0 && (
          <button
            type="button"
            id="toggle-seller-trend-btn"
            className="btn btn-sm btn-outline-secondary rounded-pill px-3"
            onClick={() => setShowTrend((prev) => !prev)}
          >
            {showTrend ? 'Hide 7-Day Views' : '7-Day Views'}
          </button>
        )}
      </div>

      <div className="row g-2 g-md-3">
        <div className="col-6 col-md-3">
          <div className="p-2 px-3 rounded-3 border bg-body h-100">
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>Listings</div>
            <div className="fw-bold fs-5">{ov.totalListings}</div>
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>
              {ov.approvedListings} live · {ov.pendingListings} pending · {ov.rejectedListings} rejected
            </div>
          </div>
        </div>

        <div className="col-6 col-md-3">
          <div className="p-2 px-3 rounded-3 border bg-body h-100">
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>Items marked sold</div>
            <div className="fw-bold fs-5">{ov.soldListings}</div>
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>
              Owner-marked availability
            </div>
          </div>
        </div>

        <div className="col-6 col-md-3">
          <div className="p-2 px-3 rounded-3 border bg-body h-100">
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>Detail Views / Saves</div>
            <div className="fw-bold fs-5">
              {ov.totalViews} <span className="text-muted fw-normal fs-6">/ {ov.totalWishlistSaves}</span>
            </div>
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>
              {ov.totalEnquiries} buyer {ov.totalEnquiries === 1 ? 'enquiry' : 'enquiries'}
            </div>
          </div>
        </div>

        <div className="col-6 col-md-3">
          <div className="p-2 px-3 rounded-3 border bg-body h-100">
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>Seller Rating</div>
            <div className="fw-bold fs-5">
              {ov.sellerRatingCount > 0 ? `${Number(ov.sellerRatingAvg).toFixed(1)} ★` : 'Not rated'}
            </div>
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>
              {ov.sellerRatingCount} {ov.sellerRatingCount === 1 ? 'review' : 'reviews'}
            </div>
          </div>
        </div>
      </div>

      {showTrend && analytics.dailyTrend.length > 0 && (
        <div className="mt-3 pt-3 border-top">
          <div className="small fw-semibold mb-2">Recorded Daily Views (Last 7 Days UTC)</div>
          <div className="d-flex align-items-end gap-2" style={{ height: '76px' }}>
            {analytics.dailyTrend.map((d) => {
              const barPct = Math.round((Number(d.views || 0) / maxDailyViews) * 100);
              return (
                <div key={d.date} className="flex-fill d-flex flex-column align-items-center gap-1" style={{ minWidth: 0 }}>
                  <span className="text-muted" style={{ fontSize: '0.66rem' }}>{d.views}</span>
                  <div className="w-100 bg-secondary-subtle rounded-2 d-flex align-items-end" style={{ height: '40px' }}>
                    <div
                      className="w-100 rounded-2"
                      style={{
                        height: `${Math.max(d.views > 0 ? 12 : 2, barPct)}%`,
                        backgroundColor: d.views > 0 ? 'var(--unimart-maroon)' : 'transparent'
                      }}
                    />
                  </div>
                  <span className="text-muted text-truncate" style={{ fontSize: '0.64rem' }}>
                    {d.date.slice(5)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {analytics.error && (
        <div className="small text-danger mt-2">{analytics.error}</div>
      )}
    </section>
  );
}
