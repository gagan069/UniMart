import React, { useCallback, useEffect, useState } from 'react';
import { trustApi } from '../api/trustApi.js';
import { isAdmin } from '../lib/permissions.js';
import Pagination from './Pagination.jsx';

export default function SellerReputationSection({
  sellerId,
  sellerName,
  sellerDepartment,
  initialSellerSummary = null,
  user,
  isStudentModeActive = false,
  onReportSeller
}) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState({
    seller: initialSellerSummary,
    items: [],
    eligibility: null,
    pagination: { page: 1, pageSize: 6, total: 0, totalPages: 1 },
    loading: true,
    error: null
  });

  const [isComposerOpen, setIsComposerOpen] = useState(false);
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');

  const [moderatingReview, setModeratingReview] = useState(null);
  const [modReason, setModReason] = useState('');

  const fetchReviews = useCallback(async (signal) => {
    if (!sellerId) return;
    try {
      const res = await trustApi.getSellerReviews(sellerId, {
        user,
        sellerName,
        sellerDepartment,
        page,
        pageSize: 6,
        signal
      });
      setData({
        seller: res.seller || initialSellerSummary,
        items: Array.isArray(res.items) ? res.items : [],
        eligibility: res.eligibility || null,
        pagination: res.pagination || { page: 1, pageSize: 6, total: 0, totalPages: 1 },
        loading: false,
        error: null
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      setData((prev) => ({
        ...prev,
        loading: false,
        error: err?.message || 'Unable to load seller reviews.'
      }));
    }
  }, [sellerId, user, sellerName, sellerDepartment, page, initialSellerSummary]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve().then(() => fetchReviews(controller.signal));
    return () => controller.abort();
  }, [fetchReviews]);

  const seller = data.seller || initialSellerSummary;
  const ratingCount = Number(seller?.ratingCount || 0);
  const ratingAvg = Number(seller?.ratingAvg || 0);
  const histogram = seller?.ratingHistogram || { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
  const myReview = data.eligibility?.myReview || null;
  const canSubmit = Boolean(data.eligibility?.eligible);
  const isSelfSeller = user?.id && String(user.id) === String(sellerId);
  const canModerate = isAdmin(user) && !isStudentModeActive && !isSelfSeller;

  const openEditor = () => {
    setFormError('');
    setStatusNotice('');
    if (myReview) {
      setRating(Number(myReview.rating || 5));
      setComment(myReview.comment || '');
    } else {
      setRating(5);
      setComment('');
    }
    setIsComposerOpen(true);
  };

  const handleSubmitReview = async (e) => {
    e.preventDefault();
    setFormError('');
    if (comment.trim().length > 1000) {
      setFormError('Review text cannot exceed 1,000 characters.');
      return;
    }
    setSubmitting(true);
    try {
      if (myReview) {
        await trustApi.updateMySellerReview(sellerId, user, { rating, comment: comment.trim() });
        setStatusNotice('Your seller review was updated.');
      } else {
        await trustApi.createSellerReview(sellerId, user, { rating, comment: comment.trim() });
        setStatusNotice('Your seller review has been published.');
      }
      setIsComposerOpen(false);
      await fetchReviews();
    } catch (err) {
      setFormError(err?.message || 'Unable to save review.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteOwnReview = async () => {
    setSubmitting(true);
    setFormError('');
    try {
      await trustApi.deleteMySellerReview(sellerId, user);
      setStatusNotice('Your review was removed.');
      setIsComposerOpen(false);
      await fetchReviews();
    } catch (err) {
      setFormError(err?.message || 'Unable to remove review.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleModerateSubmit = async (e) => {
    e.preventDefault();
    if (!moderatingReview || modReason.trim().length < 5) return;
    setSubmitting(true);
    try {
      await trustApi.moderateSellerReview(moderatingReview.id, {
        hidden: true,
        reason: modReason.trim()
      });
      setModeratingReview(null);
      setModReason('');
      setStatusNotice('Review hidden by administration.');
      await fetchReviews();
    } catch (err) {
      setFormError(err?.message || 'Unable to moderate review.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!sellerId) return null;

  return (
    <section
      id="seller-reputation-section"
      className="mt-4 pt-4 border-top"
      aria-labelledby="seller-reputation-heading"
    >
      <div className="d-flex justify-content-between align-items-start flex-wrap gap-3 mb-3">
        <div>
          <div className="d-flex align-items-center flex-wrap gap-2">
            <h2 id="seller-reputation-heading" className="h5 fw-bold mb-0">
              Seller Trust &amp; Reviews
            </h2>
            {seller?.verifiedStudent && (
              <span className="badge rounded-pill text-bg-success d-inline-flex align-items-center gap-1" style={{ fontSize: '0.7rem' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>verified</span>
                <span>Verified Student</span>
              </span>
            )}
          </div>
          <p className="small text-muted mb-0 mt-1">
            {seller?.name || sellerName || 'Campus Member'}
            {seller?.department ? ` · ${seller.department}` : ''}
            {Number(seller?.soldCount || 0) > 0 ? ` · ${seller.soldCount} marked sold` : ''}
          </p>
        </div>

        <div className="d-flex align-items-center gap-2 flex-wrap">
          {!isSelfSeller && canSubmit && (
            <button
              type="button"
              id="open-seller-review-btn"
              className="btn btn-sm btn-outline-danger rounded-pill px-3 fw-semibold"
              onClick={openEditor}
            >
              {myReview ? 'Edit Your Review' : 'Rate Seller'}
            </button>
          )}
          {!isSelfSeller && myReview && (
            <button
              type="button"
              id="delete-own-review-btn"
              className="btn btn-sm btn-outline-secondary rounded-pill px-3"
              disabled={submitting}
              onClick={handleDeleteOwnReview}
            >
              Remove Review
            </button>
          )}
          {!isSelfSeller && onReportSeller && (
            <button
              type="button"
              className="btn btn-sm btn-link text-muted text-decoration-none px-2 py-0 d-inline-flex align-items-center gap-1"
              style={{ minHeight: '24px' }}
              onClick={onReportSeller}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>flag</span>
              <span>Report seller</span>
            </button>
          )}
        </div>
      </div>

      {/* Aggregate Summary + Distribution */}
      <div className="row g-3 mb-3">
        <div className="col-12 col-md-4">
          <div className="p-3 rounded-4 border bg-body-tertiary h-100 d-flex flex-column justify-content-center align-items-center text-center">
            {ratingCount > 0 ? (
              <>
                <div className="display-6 fw-bold" style={{ color: 'var(--unimart-brand, #70182c)' }}>
                  {ratingAvg.toFixed(1)}
                </div>
                <div className="d-flex align-items-center gap-1 my-1" aria-label={`${ratingAvg.toFixed(1)} out of 5 stars`}>
                  {[1, 2, 3, 4, 5].map((s) => (
                    <span
                      key={s}
                      className="material-symbols-outlined"
                      style={{
                        fontSize: '18px',
                        color: s <= Math.round(ratingAvg) ? '#f59e0b' : 'var(--unimart-star-muted, #cbd5e1)'
                      }}
                    >
                      star
                    </span>
                  ))}
                </div>
                <div className="small text-muted">
                  Based on {ratingCount} {ratingCount === 1 ? 'review' : 'reviews'}
                </div>
              </>
            ) : (
              <>
                <div className="fw-bold fs-6 text-muted">Not rated yet</div>
                <div className="small text-muted mt-1">
                  No student reviews submitted yet.
                </div>
              </>
            )}
          </div>
        </div>

        <div className="col-12 col-md-8">
          <div className="p-3 rounded-4 border bg-body-tertiary h-100 d-flex flex-column justify-content-center gap-1">
            {[5, 4, 3, 2, 1].map((star) => {
              const cnt = Number(histogram[String(star)] || 0);
              const pct = ratingCount > 0 ? Math.round((cnt / ratingCount) * 100) : 0;
              return (
                <div key={star} className="d-flex align-items-center gap-2 small">
                  <span style={{ width: '40px' }} className="text-muted fw-semibold">{star} ★</span>
                  <div className="progress flex-grow-1" style={{ height: '7px' }}>
                    <div
                      className="progress-bar"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: 'var(--unimart-brand, #70182c)'
                      }}
                      role="progressbar"
                      aria-label={`${star} star ratings`}
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    />
                  </div>
                  <span style={{ width: '28px', textAlign: 'right' }} className="text-muted">{cnt}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {!isSelfSeller && user && !canSubmit && !data.loading && (
        <p className="small text-muted mb-3">
          Note: Students can rate a seller after an established two-way marketplace chat with them.
        </p>
      )}

      {statusNotice && (
        <div className="alert alert-success py-2 px-3 small mb-3" role="status">
          {statusNotice}
        </div>
      )}
      {formError && !isComposerOpen && (
        <div className="alert alert-danger py-2 px-3 small mb-3" role="alert">
          {formError}
        </div>
      )}

      {/* Composer Form */}
      {isComposerOpen && (
        <form onSubmit={handleSubmitReview} className="p-3 rounded-4 border bg-body-tertiary mb-3">
          <div className="fw-semibold small mb-2">
            {myReview ? 'Update Your Seller Review' : 'Leave a Seller Review'}
          </div>
          <div className="d-flex align-items-center gap-1 mb-3" role="radiogroup" aria-label="Star rating">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                role="radio"
                aria-checked={rating === star}
                aria-label={`${star} star${star > 1 ? 's' : ''}`}
                className="btn btn-sm p-1 border-0 bg-transparent"
                onClick={() => setRating(star)}
              >
                <span
                  className="material-symbols-outlined"
                  style={{
                    fontSize: '26px',
                    color: star <= rating ? '#f59e0b' : 'var(--unimart-star-muted, #cbd5e1)'
                  }}
                >
                  star
                </span>
              </button>
            ))}
            <span className="small text-muted ms-2">{rating} / 5</span>
          </div>

          <div className="mb-2">
            <div className="d-flex justify-content-between align-items-center mb-1">
              <label htmlFor="seller-review-comment" className="form-label small fw-semibold mb-0">
                Written Review (Optional)
              </label>
              <span className="text-muted" style={{ fontSize: '0.72rem' }}>
                {comment.trim().length}/1000
              </span>
            </div>
            <textarea
              id="seller-review-comment"
              className="form-control form-control-sm rounded-3"
              rows={3}
              maxLength={1000}
              placeholder="Share your experience communicating and meeting with this seller..."
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={submitting}
            />
          </div>

          {formError && (
            <div className="alert alert-danger py-2 px-3 small mb-2" role="alert">
              {formError}
            </div>
          )}

          <div className="d-flex justify-content-end gap-2">
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary rounded-pill px-3"
              disabled={submitting}
              onClick={() => setIsComposerOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              id="seller-review-submit-btn"
              className="btn btn-sm btn-danger rounded-pill px-4 fw-semibold"
              disabled={submitting}
            >
              {submitting ? 'Saving...' : myReview ? 'Update Review' : 'Submit Review'}
            </button>
          </div>
        </form>
      )}

      {/* Review List */}
      {data.loading && data.items.length === 0 ? (
        <div className="small text-muted py-2">Loading seller reviews...</div>
      ) : data.items.length === 0 ? (
        <div className="small text-muted py-2">No written seller reviews yet.</div>
      ) : (
        <div className="d-flex flex-column gap-2">
          {data.items.map((rev) => (
            <article key={rev.id} className="p-3 rounded-3 border bg-body-tertiary">
              <div className="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-1">
                <div className="d-flex align-items-center flex-wrap gap-2">
                  <span className="fw-semibold small">{rev.reviewerName || 'Campus Student'}</span>
                  <span className="badge rounded-pill bg-secondary-subtle text-secondary-emphasis" style={{ fontSize: '0.66rem' }}>
                    {rev.interactionLabel || 'Interacted with seller'}
                  </span>
                </div>
                <div className="d-flex align-items-center gap-2">
                  <span className="small fw-semibold text-warning-emphasis">{rev.rating} ★</span>
                  {canModerate && !rev.isOwnReview && (
                    <button
                      type="button"
                      className="btn btn-link btn-sm p-0 text-danger text-decoration-none"
                      style={{ fontSize: '0.72rem' }}
                      onClick={() => {
                        setModeratingReview(rev);
                        setModReason('');
                      }}
                    >
                      Hide review
                    </button>
                  )}
                </div>
              </div>
              {rev.comment && (
                <p className="small mb-0 text-muted" style={{ whiteSpace: 'pre-wrap' }}>
                  {rev.comment}
                </p>
              )}
            </article>
          ))}
        </div>
      )}

      {data.pagination.total > data.pagination.pageSize && (
        <div className="mt-3">
          <Pagination
            currentPage={data.pagination.page}
            totalItems={data.pagination.total}
            pageSize={data.pagination.pageSize}
            onPageChange={setPage}
            itemLabel="reviews"
          />
        </div>
      )}

      {moderatingReview && (
        <div
          className="unimart-listing-modal-backdrop"
          style={{ zIndex: 1090 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !submitting) setModeratingReview(null);
          }}
          role="presentation"
        >
          <form onSubmit={handleModerateSubmit} className="card border-0 shadow-lg rounded-4 p-4" style={{ maxWidth: '420px', width: '100%' }}>
            <h3 className="h6 fw-bold mb-2">Hide Abusive Review</h3>
            <p className="small text-muted mb-2">
              Provide a moderation reason (at least 5 characters). Hidden reviews are excluded from public rating averages.
            </p>
            <textarea
              className="form-control form-control-sm rounded-3 mb-3"
              rows={3}
              required
              minLength={5}
              maxLength={500}
              value={modReason}
              onChange={(e) => setModReason(e.target.value)}
            />
            <div className="d-flex justify-content-end gap-2">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary rounded-pill px-3"
                onClick={() => setModeratingReview(null)}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-sm btn-danger rounded-pill px-3 fw-semibold" disabled={submitting}>
                Hide Review
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
