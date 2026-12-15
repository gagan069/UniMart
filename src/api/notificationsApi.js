import { IS_DEMO_MODE } from '../lib/demoMode.js';
import {
  readPersistedNotifications,
  writePersistedNotifications,
  MAX_NOTIFICATIONS
} from '../lib/accountStorage.js';
import { apiRequest } from './httpClient.js';
import { normalizeBackendNotification } from './listingMapper.js';

export const notificationsApi = {
  async listNotifications(user, { page = 1, pageSize = 20, signal } = {}) {
    if (!user?.id) {
      return { items: [], unreadCount: 0, pagination: { page: 1, pageSize, total: 0, totalPages: 0 } };
    }
    if (IS_DEMO_MODE) {
      const items = readPersistedNotifications(user);
      const unreadCount = items.filter((n) => !n.read).length;
      return {
        items,
        unreadCount,
        pagination: { page: 1, pageSize: items.length || pageSize, total: items.length, totalPages: 1 }
      };
    }

    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize)
    });
    const res = await apiRequest(`/api/notifications?${params.toString()}`, { signal });
    const items = Array.isArray(res.items) ? res.items.map(normalizeBackendNotification).filter(Boolean) : [];
    return {
      items,
      unreadCount: Number(res.unreadCount || 0),
      pagination: res.pagination || { page, pageSize, total: items.length, totalPages: 1 }
    };
  },

  async markAsRead(user, notificationId) {
    if (!user?.id || !notificationId) return null;
    if (IS_DEMO_MODE) {
      const prev = readPersistedNotifications(user);
      const next = prev.map((n) => (String(n.id) === String(notificationId) ? { ...n, read: true } : n));
      writePersistedNotifications(user, next);
      return next.find((n) => String(n.id) === String(notificationId)) || null;
    }

    const res = await apiRequest(`/api/notifications/${encodeURIComponent(notificationId)}/read`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    return res.notification ? normalizeBackendNotification(res.notification) : null;
  },

  async markAllAsRead(user) {
    if (!user?.id) return { updatedCount: 0 };
    if (IS_DEMO_MODE) {
      const prev = readPersistedNotifications(user);
      const next = prev.map((n) => ({ ...n, read: true }));
      writePersistedNotifications(user, next);
      return { updatedCount: prev.filter((n) => !n.read).length };
    }

    const res = await apiRequest('/api/notifications/read-all', {
      method: 'POST',
      body: JSON.stringify({})
    });
    return { updatedCount: Number(res.updatedCount || 0) };
  },

  clearDemoNotifications(user) {
    if (!IS_DEMO_MODE || !user?.id) return;
    writePersistedNotifications(user, []);
  },

  addDemoNotification(user, entries) {
    if (!IS_DEMO_MODE || !user?.id) return;
    writePersistedNotifications(user, (entries || []).slice(0, MAX_NOTIFICATIONS));
  },

  async getPreferences(user) {
    if (!user?.id) return { priceDrops: true };
    if (IS_DEMO_MODE) {
      try {
        const raw = localStorage.getItem(`unimart_notif_prefs_${user.id}`);
        const parsed = raw ? JSON.parse(raw) : null;
        return { priceDrops: parsed?.priceDrops !== false };
      } catch {
        return { priceDrops: true };
      }
    }
    const res = await apiRequest('/api/notifications/preferences');
    return res?.preferences || { priceDrops: true };
  },

  async updatePreferences(user, preferences) {
    if (!user?.id) return { priceDrops: true };
    if (IS_DEMO_MODE) {
      const next = { priceDrops: preferences?.priceDrops !== false };
      try {
        localStorage.setItem(`unimart_notif_prefs_${user.id}`, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    }
    const res = await apiRequest('/api/notifications/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ priceDrops: Boolean(preferences?.priceDrops) })
    });
    return res?.preferences || { priceDrops: Boolean(preferences?.priceDrops) };
  }
};

export default notificationsApi;
