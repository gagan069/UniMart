import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { getAccountKey } from '../lib/accountStorage.js';
import { apiRequest } from './httpClient.js';

const DEMO_REPORTS_PREFIX = 'unimart_f2_demo_reports_v1';
const DEMO_FEEDBACK_PREFIX = 'unimart_f2_demo_feedback_v1';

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
  }
};

export default trustApi;
