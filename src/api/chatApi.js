// src/api/chatApi.js
/**
 * UNIMART Chat API
 *
 * - Demo Mode (`IS_DEMO_MODE === true`): preserves localStorage simulation via `db.js`.
 * - Backend Mode (`IS_DEMO_MODE === false`): contract-ready REST client for M5/M6 endpoints
 *   (`/api/conversations*`) over same-origin HttpOnly session cookies and CSRF headers.
 *   Note: Ordinary Backend Mode chat UI (`ChatContext.jsx`) remains gated until M6 integration.
 */

import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { getTable, setTable, delay } from './db.js';
import { apiRequest } from './httpClient.js';
import { listingsApi } from './listingsApi.js';

export const chatApi = {
  /**
   * Get paginated conversations involving the authenticated user.
   */
  async getConversations(userIdOrOptions = null, maybeOptions = {}) {
    if (IS_DEMO_MODE) {
      const userId = typeof userIdOrOptions === 'object' ? userIdOrOptions?.userId : userIdOrOptions;
      await delay(250);
      if (!userId) {
        throw new Error('Please log in with your Chitkara account to access campus chat.');
      }

      const conversations = getTable('conversations') || [];
      const messages = getTable('messages') || [];
      const users = getTable('users') || [];
      const listingsRes = await listingsApi.getListings();
      const allListings = listingsRes.data || [];

      const userConvs = conversations.filter(
        (c) => c.buyer_id === userId || c.seller_id === userId
      );

      const populated = userConvs.map((conv) => {
        const otherUserId = conv.buyer_id === userId ? conv.seller_id : conv.buyer_id;
        const otherUser = users.find((u) => u.id === otherUserId) || {
          name: 'Campus Student',
          email: ''
        };

        const listing = allListings.find((l) => Number(l.id) === Number(conv.listing_id)) || null;
        const convMessages = messages
          .filter((m) => m.conversation_id === conv.id)
          .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

        return {
          id: conv.id,
          listing_id: conv.listing_id,
          buyer_id: conv.buyer_id,
          seller_id: conv.seller_id,
          created_at: conv.created_at,
          participant: {
            id: otherUserId,
            name: otherUser.name,
            email: otherUser.email,
            avatar: otherUser.name.charAt(0).toUpperCase(),
            roleLabel: conv.buyer_id === userId ? 'Seller' : 'Buyer'
          },
          listing,
          messages: convMessages,
          lastMessage: convMessages[convMessages.length - 1] || null
        };
      });

      return { data: populated };
    }

    const opts = typeof userIdOrOptions === 'object' && userIdOrOptions !== null
      ? userIdOrOptions
      : maybeOptions;
    const params = new URLSearchParams();
    if (opts.page) params.set('page', String(opts.page));
    if (opts.pageSize) params.set('pageSize', String(opts.pageSize));
    if (opts.scope) params.set('scope', String(opts.scope));
    if (opts.q) params.set('q', String(opts.q));
    const qs = params.toString();
    return apiRequest(`/api/conversations${qs ? `?${qs}` : ''}`, { signal: opts.signal });
  },

  /**
   * Start a new listing-specific conversation or retrieve an existing one.
   * In Backend Mode, buyer identity is derived from the session and seller identity from the listing.
   */
  async startOrGetConversation({ listingId, buyerId, sellerId } = {}, { signal } = {}) {
    if (IS_DEMO_MODE) {
      await delay(200);
      if (!buyerId) {
        throw new Error('Please log in with your Chitkara account to message sellers.');
      }

      if (buyerId === sellerId) {
        throw new Error('You cannot start a chat on your own listing.');
      }

      const conversations = getTable('conversations') || [];
      let conv = conversations.find(
        (c) =>
          Number(c.listing_id) === Number(listingId) &&
          c.buyer_id === buyerId &&
          c.seller_id === sellerId
      );

      if (!conv) {
        conv = {
          id: `conv_${listingId}_${buyerId}_${Date.now()}`,
          listing_id: Number(listingId),
          buyer_id: buyerId,
          seller_id: sellerId,
          created_at: new Date().toISOString()
        };
        conversations.unshift(conv);
        setTable('conversations', conversations);
      }

      return { data: conv };
    }

    return apiRequest('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ listingId: String(listingId ?? '').trim() }),
      signal
    });
  },

  async getConversation(conversationId, { signal } = {}) {
    return apiRequest(`/api/conversations/${encodeURIComponent(String(conversationId))}`, { signal });
  },

  async getMessages(
    conversationId,
    { limit, beforeSeq, afterSeq, updatedAfterMs, afterReactionRev, afterMutationRev, signal } = {}
  ) {
    const params = new URLSearchParams();
    if (limit != null) params.set('limit', String(limit));
    if (beforeSeq != null) params.set('beforeSeq', String(beforeSeq));
    if (afterSeq != null) params.set('afterSeq', String(afterSeq));
    if (updatedAfterMs != null) params.set('updatedAfterMs', String(updatedAfterMs));
    if (afterReactionRev != null) params.set('afterReactionRev', String(afterReactionRev));
    if (afterMutationRev != null) params.set('afterMutationRev', String(afterMutationRev));
    const qs = params.toString();
    return apiRequest(
      `/api/conversations/${encodeURIComponent(String(conversationId))}/messages${qs ? `?${qs}` : ''}`,
      { signal }
    );
  },

  async getRealtimeToken({ signal } = {}) {
    return apiRequest('/api/auth/realtime-token', {
      method: 'POST',
      body: JSON.stringify({}),
      signal
    });
  },

  /**
   * Send a message in a conversation with idempotency protection via clientMessageId.
   */
  async sendMessage(
    { conversationId, senderId, body, clientMessageId, replyToMessageId } = {},
    { signal } = {}
  ) {
    if (IS_DEMO_MODE) {
      await delay(150);
      if (!senderId) throw new Error('Authentication required.');
      if (!body || !body.trim()) throw new Error('Message body cannot be empty.');

      const messages = getTable('messages') || [];
      const newMessage = {
        id: `msg_${Date.now()}`,
        conversation_id: conversationId,
        sender_id: senderId,
        body: body.trim(),
        created_at: new Date().toISOString()
      };

      messages.push(newMessage);
      setTable('messages', messages);

      return { data: newMessage };
    }

    return apiRequest(`/api/conversations/${encodeURIComponent(String(conversationId))}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        body,
        clientMessageId,
        ...(replyToMessageId ? { replyToMessageId: String(replyToMessageId) } : {})
      }),
      signal
    });
  },

  async editMessage(conversationId, messageId, body, { expectedMutationRev, signal } = {}) {
    return apiRequest(
      `/api/conversations/${encodeURIComponent(String(conversationId))}/messages/${encodeURIComponent(String(messageId))}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          body,
          ...(expectedMutationRev != null ? { expectedMutationRev } : {})
        }),
        signal
      }
    );
  },

  async deleteMessage(conversationId, messageId, { scope = 'me', signal } = {}) {
    const qs = scope ? `?scope=${encodeURIComponent(String(scope))}` : '';
    return apiRequest(
      `/api/conversations/${encodeURIComponent(String(conversationId))}/messages/${encodeURIComponent(String(messageId))}${qs}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ scope }),
        signal
      }
    );
  },

  async clearConversation(conversationId, { signal } = {}) {
    return apiRequest(`/api/conversations/${encodeURIComponent(String(conversationId))}/clear`, {
      method: 'POST',
      body: JSON.stringify({}),
      signal
    });
  },

  async setConversationArchived(conversationId, archived, { signal } = {}) {
    return apiRequest(`/api/conversations/${encodeURIComponent(String(conversationId))}/archive`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: Boolean(archived) }),
      signal
    });
  },

  async markAsRead(conversationId, { lastReadSeq, signal } = {}) {
    const payload = lastReadSeq != null ? { lastReadSeq } : {};
    return apiRequest(`/api/conversations/${encodeURIComponent(String(conversationId))}/read`, {
      method: 'POST',
      body: JSON.stringify(payload),
      signal
    });
  },

  async getUnreadCount({ signal } = {}) {
    return apiRequest('/api/conversations/unread-count', { signal });
  },

  /**
   * Persist at most one reaction per user per message using idempotent 'set' / 'remove'
   * actions (or 'toggle' for direct API callers).
   */
  async toggleReaction(conversationId, messageId, emoji, { action = 'set', signal } = {}) {
    return apiRequest(
      `/api/conversations/${encodeURIComponent(String(conversationId))}/messages/${encodeURIComponent(String(messageId))}/reactions`,
      {
        method: 'POST',
        body: JSON.stringify({ emoji, action }),
        signal
      }
    );
  }
};

export default chatApi;
