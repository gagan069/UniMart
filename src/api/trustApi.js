import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { getAccountKey } from '../lib/accountStorage.js';
import { loadDemoConversations } from '../context/chatHelpers.js';
import { apiRequest } from './httpClient.js';

const DEMO_REPORTS_PREFIX = 'unimart_f2_demo_reports_v1';
const DEMO_FEEDBACK_PREFIX = 'unimart_f2_demo_feedback_v1';
const DEMO_REVIEWS_PREFIX = 'unimart_f2_demo_seller_reviews_v1';

const DEMO_SEED_REVIEWS = [
  {
    id: 'demo_seed_rev_1',
    sellerUid: 'demo-seller',
    reviewerUid: 'demo_seed_buyer_1',
    reviewerName: 'Ananya S. (CSE)',
    rating: 5,
    comment: 'Quick meetup outside Library Entrance and textbook was in great condition as described.',
    interactionLabel: 'Interacted with seller',
    hidden: false,
    createdAt: '2026-02-12T10:30:00.000Z',
    updatedAt: '2026-02-12T10:30:00.000Z'
  },
  {
    id: 'demo_seed_rev_2',
    sellerUid: 'demo-seller',
    reviewerUid: 'demo_seed_buyer_2',
    reviewerName: 'Rohan M. (ECE)',
    rating: 4,
    comment: 'Prompt replies on chat and smooth campus handover.',
    interactionLabel: 'Interacted with seller',
    hidden: false,
    createdAt: '2026-02-04T15:20:00.000Z',
    updatedAt: '2026-02-04T15:20:00.000Z'
  }
];

function readDemoStore(key, fallback = []) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeDemoStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors in demo mode
  }
}

export const LISTING_REPORT_REASON_OPTIONS = [
  { value: 'misleading_info', label: 'Misleading information' },
  { value: 'incorrect_condition', label: 'Incorrect product condition' },
  { value: 'suspected_scam', label: 'Suspected scam or fraud' },
  { value: 'prohibited_item', label: 'Inappropriate or prohibited item' },
  { value: 'duplicate_spam', label: 'Duplicate or spam listing' },
  { value: 'other', label: 'Other' }
];

export const SELLER_REPORT_REASON_OPTIONS = [
  { value: 'suspected_fraud', label: 'Suspected fraud or scam' },
  { value: 'harassment', label: 'Harassment or inappropriate behaviour' },
  { value: 'misleading_identity', label: 'Misleading identity or information' },
  { value: 'repeated_spam', label: 'Repeated spam' },
  { value: 'unsafe_conduct', label: 'Unsafe or inappropriate conduct' },
  { value: 'other', label: 'Other' }
];

export const FEEDBACK_CATEGORY_OPTIONS = [
  { value: 'feature_suggestion', label: 'Feature suggestion' },
  { value: 'bug_report', label: 'Bug report' },
  { value: 'design_usability', label: 'Design and usability' },
  { value: 'performance_issue', label: 'Performance issue' },
  { value: 'general', label: 'General feedback' }
];

export const trustApi = {
  async submitReport(user, payload) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user) || 'guest';
      const all = readDemoStore(DEMO_REPORTS_PREFIX);
      const targetKey = payload.type === 'listing' ? String(payload.targetListingId) : String(payload.targetSellerId);
      const dup = all.find(
        (r) =>
          r.reporterUid === acct &&
          r.type === payload.type &&
          (payload.type === 'listing' ? String(r.targetListingId) : String(r.targetSellerId)) === targetKey &&
          (r.status === 'open' || r.status === 'under_review')
      );
      if (dup) {
        const err = new Error('You already have an active report under review for this target.');
        err.code = 'DUPLICATE_REPORT_PENDING';
        throw err;
      }
      const nowIso = new Date().toISOString();
      const entry = {
        id: `rep_demo_${Date.now()}`,
        type: payload.type,
        reporterUid: acct,
        reporterName: user?.name || 'Student',
        targetListingId: payload.targetListingId ? String(payload.targetListingId) : null,
        targetTitle: payload.targetTitle || null,
        targetSellerId: payload.targetSellerId ? String(payload.targetSellerId) : null,
        targetSellerName: payload.targetSellerName || 'Campus Member',
        conversationId: payload.conversationId || null,
        reasonCategory: payload.reasonCategory,
        explanation: String(payload.explanation || '').trim(),
        status: 'open',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      writeDemoStore(DEMO_REPORTS_PREFIX, [entry, ...all].slice(0, 100));
      return { report: entry, message: 'Report submitted for campus administration review.' };
    }

    return apiRequest('/api/reports', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async getMyReports(user) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user) || 'guest';
      const items = readDemoStore(DEMO_REPORTS_PREFIX).filter((r) => r.reporterUid === acct);
      return { items };
    }
    return apiRequest('/api/reports/mine');
  },

  async adminListReports({ type = 'all', status = 'all', reasonCategory = 'all', page = 1, pageSize = 20, signal } = {}) {
    if (IS_DEMO_MODE) {
      const all = readDemoStore(DEMO_REPORTS_PREFIX);
      const counts = {
        open: all.filter((r) => r.status === 'open').length,
        under_review: all.filter((r) => r.status === 'under_review').length,
        resolved: all.filter((r) => r.status === 'resolved').length,
        dismissed: all.filter((r) => r.status === 'dismissed').length
      };
      const filtered = all.filter((r) => {
        if (type !== 'all' && r.type !== type) return false;
        if (status !== 'all' && r.status !== status) return false;
        if (reasonCategory !== 'all' && r.reasonCategory !== reasonCategory) return false;
        return true;
      });
      return {
        items: filtered.slice((page - 1) * pageSize, page * pageSize),
        counts,
        pagination: { page, pageSize, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)) }
      };
    }

    const params = new URLSearchParams({
      type,
      status,
      reasonCategory,
      page: String(page),
      pageSize: String(pageSize)
    });
    return apiRequest(`/api/admin/reports?${params.toString()}`, { signal });
  },

  async adminUpdateReport(reportId, payload) {
    if (IS_DEMO_MODE) {
      const all = readDemoStore(DEMO_REPORTS_PREFIX);
      const nowIso = new Date().toISOString();
      const next = all.map((r) =>
        String(r.id) === String(reportId)
          ? {
              ...r,
              status: payload.status,
              resolutionNote: payload.resolutionNote || r.resolutionNote || null,
              version: Number(r.version || 1) + 1,
              resolvedAt: payload.status === 'resolved' || payload.status === 'dismissed' ? nowIso : r.resolvedAt,
              updatedAt: nowIso
            }
          : r
      );
      writeDemoStore(DEMO_REPORTS_PREFIX, next);
      return { report: next.find((r) => String(r.id) === String(reportId)), message: 'Report updated.' };
    }

    return apiRequest(`/api/admin/reports/${encodeURIComponent(reportId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
  },

  async submitFeedback(user, payload) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user) || 'guest';
      const all = readDemoStore(DEMO_FEEDBACK_PREFIX);
      const nowIso = new Date().toISOString();
      const entry = {
        id: `fb_demo_${Date.now()}`,
        submitterUid: acct,
        submitterName: user?.name || 'Student',
        category: payload.category,
        subject: payload.subject ? String(payload.subject).trim() : null,
        body: String(payload.body || '').trim(),
        context: payload.context || null,
        status: 'new',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      writeDemoStore(DEMO_FEEDBACK_PREFIX, [entry, ...all].slice(0, 100));
      return { feedback: entry, message: 'Thank you for helping improve UniMart!' };
    }

    return apiRequest('/api/feedback', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async getMyFeedback(user) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user) || 'guest';
      const items = readDemoStore(DEMO_FEEDBACK_PREFIX).filter((f) => f.submitterUid === acct);
      return { items };
    }
    return apiRequest('/api/feedback/mine');
  },

  async adminListFeedback({ status = 'all', category = 'all', page = 1, pageSize = 20, signal } = {}) {
    if (IS_DEMO_MODE) {
      const all = readDemoStore(DEMO_FEEDBACK_PREFIX);
      const counts = {
        new: all.filter((f) => f.status === 'new').length,
        reviewed: all.filter((f) => f.status === 'reviewed').length,
        resolved: all.filter((f) => f.status === 'resolved').length,
        archived: all.filter((f) => f.status === 'archived').length
      };
      const filtered = all.filter((f) => {
        if (status !== 'all' && f.status !== status) return false;
        if (category !== 'all' && f.category !== category) return false;
        return true;
      });
      return {
        items: filtered.slice((page - 1) * pageSize, page * pageSize),
        counts,
        pagination: { page, pageSize, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)) }
      };
    }

    const params = new URLSearchParams({
      status,
      category,
      page: String(page),
      pageSize: String(pageSize)
    });
    return apiRequest(`/api/admin/feedback?${params.toString()}`, { signal });
  },

  async adminUpdateFeedback(feedbackId, payload) {
    if (IS_DEMO_MODE) {
      const all = readDemoStore(DEMO_FEEDBACK_PREFIX);
      const nowIso = new Date().toISOString();
      const next = all.map((f) =>
        String(f.id) === String(feedbackId)
          ? {
              ...f,
              status: payload.status,
              adminNote: payload.adminNote !== undefined ? payload.adminNote : f.adminNote,
              version: Number(f.version || 1) + 1,
              updatedAt: nowIso
            }
          : f
      );
      writeDemoStore(DEMO_FEEDBACK_PREFIX, next);
      return { feedback: next.find((f) => String(f.id) === String(feedbackId)), message: 'Feedback updated.' };
    }

    return apiRequest(`/api/admin/feedback/${encodeURIComponent(feedbackId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
  },

  async getSellerReviews(sellerId, { user = null, sellerName = 'Campus Member', sellerDepartment = null, page = 1, pageSize = 8, signal } = {}) {
    if (IS_DEMO_MODE) {
      const sid = String(sellerId || 'demo-seller');
      const acct = getAccountKey(user);
      const customReviews = readDemoStore(DEMO_REVIEWS_PREFIX);
      const allForSeller = [
        ...customReviews.filter((r) => String(r.sellerUid) === sid && r.status !== 'deleted'),
        ...(sid === 'demo-seller' || sid.startsWith('demo_') ? DEMO_SEED_REVIEWS.map((r) => ({ ...r, sellerUid: sid })) : [])
      ];
      const visible = allForSeller.filter((r) => !r.hidden);
      const sum = visible.reduce((acc, r) => acc + Number(r.rating || 0), 0);
      const count = visible.length;
      const hist = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
      visible.forEach((r) => {
        const k = String(r.rating);
        if (hist[k] !== undefined) hist[k] += 1;
      });
      const own = acct ? visible.find((r) => String(r.reviewerUid) === String(acct)) || null : null;
      const demoConvs = acct ? loadDemoConversations(acct) : [];
      const hasTwoWay = demoConvs.some((c) => {
        const otherId = String(c.sellerId || c.participant?.id || '');
        if (otherId !== sid) return false;
        const msgs = Array.isArray(c.messages) ? c.messages : [];
        const senders = new Set(msgs.map((m) => String(m.senderId || m.sender || '')));
        return senders.size >= 2;
      });

      return {
        seller: {
          id: sid,
          name: sellerName,
          department: sellerDepartment,
          verifiedStudent: true,
          ratingAvg: count > 0 ? Number((sum / count).toFixed(2)) : 0,
          ratingCount: count,
          ratingHistogram: hist,
          soldCount: 0
        },
        items: visible
          .slice((page - 1) * pageSize, page * pageSize)
          .map((r) => ({ ...r, isOwnReview: Boolean(acct && String(r.reviewerUid) === String(acct)) })),
        eligibility: {
          eligible: Boolean(acct && acct !== sid && (hasTwoWay || Boolean(own))),
          reason: !acct ? 'AUTH_REQUIRED' : acct === sid ? 'SELF_REVIEW' : hasTwoWay ? 'TWO_WAY_CHAT' : 'NO_TWO_WAY_REPLY',
          hasExistingReview: Boolean(own),
          myReview: own ? { ...own, isOwnReview: true } : null
        },
        pagination: { page, pageSize, total: count, totalPages: Math.max(1, Math.ceil(count / pageSize)) }
      };
    }

    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    return apiRequest(`/api/sellers/${encodeURIComponent(sellerId)}/reviews?${params.toString()}`, { signal });
  },

  async createSellerReview(sellerId, user, payload) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user);
      const custom = readDemoStore(DEMO_REVIEWS_PREFIX);
      const dup = custom.find(
        (r) => String(r.sellerUid) === String(sellerId) && String(r.reviewerUid) === String(acct) && r.status !== 'deleted'
      );
      if (dup) {
        const err = new Error('You have already reviewed this seller. Please edit your existing review instead.');
        err.code = 'DUPLICATE_REVIEW';
        throw err;
      }
      const nowIso = new Date().toISOString();
      const review = {
        id: `${sellerId}__${acct}`,
        sellerUid: String(sellerId),
        reviewerUid: String(acct),
        reviewerName: user?.name || 'Campus Student',
        rating: Number(payload.rating),
        comment: String(payload.comment || '').trim(),
        interactionLabel: 'Interacted with seller',
        isOwnReview: true,
        hidden: false,
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso
      };
      writeDemoStore(DEMO_REVIEWS_PREFIX, [review, ...custom].slice(0, 150));
      return { review };
    }

    return apiRequest(`/api/sellers/${encodeURIComponent(sellerId)}/reviews`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async updateMySellerReview(sellerId, user, payload) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user);
      const custom = readDemoStore(DEMO_REVIEWS_PREFIX);
      const nowIso = new Date().toISOString();
      const next = custom.map((r) =>
        String(r.sellerUid) === String(sellerId) && String(r.reviewerUid) === String(acct) && r.status !== 'deleted'
          ? { ...r, rating: Number(payload.rating), comment: String(payload.comment || '').trim(), updatedAt: nowIso }
          : r
      );
      writeDemoStore(DEMO_REVIEWS_PREFIX, next);
      return { review: next.find((r) => String(r.sellerUid) === String(sellerId) && String(r.reviewerUid) === String(acct)) };
    }

    return apiRequest(`/api/sellers/${encodeURIComponent(sellerId)}/reviews/mine`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
  },

  async deleteMySellerReview(sellerId, user) {
    if (IS_DEMO_MODE) {
      const acct = getAccountKey(user);
      const custom = readDemoStore(DEMO_REVIEWS_PREFIX);
      const next = custom.filter(
        (r) => !(String(r.sellerUid) === String(sellerId) && String(r.reviewerUid) === String(acct))
      );
      writeDemoStore(DEMO_REVIEWS_PREFIX, next);
      return { deleted: true };
    }

    return apiRequest(`/api/sellers/${encodeURIComponent(sellerId)}/reviews/mine`, {
      method: 'DELETE'
    });
  },

  async moderateSellerReview(reviewId, payload) {
    if (IS_DEMO_MODE) {
      const custom = readDemoStore(DEMO_REVIEWS_PREFIX);
      const next = custom.map((r) =>
        String(r.id) === String(reviewId) ? { ...r, hidden: Boolean(payload.hidden), moderationReason: payload.reason } : r
      );
      writeDemoStore(DEMO_REVIEWS_PREFIX, next);
      return { review: next.find((r) => String(r.id) === String(reviewId)) };
    }

    return apiRequest(`/api/admin/reviews/${encodeURIComponent(reviewId)}/moderate`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }
};

export default trustApi;
