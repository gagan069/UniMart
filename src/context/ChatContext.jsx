import React, { useState, useCallback, useMemo } from 'react';
import { useAuth } from './authContextState.js';
import { getAccountKey } from '../lib/accountStorage.js';
import { ChatContext } from './chatContextState.js';

const STORAGE_PREFIX = 'unimart_chat_conversations_v6_';

function loadAccountConversations(acctKey) {
  if (!acctKey) return [];
  try {
    const saved = localStorage.getItem(`${STORAGE_PREFIX}${acctKey}`);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn('Failed to load chat history', e);
  }
  return [];
}

export function ChatProvider({ children }) {
  const { user } = useAuth() || {};
  const acctKey = getAccountKey(user);

  const [chatStore, setChatStore] = useState(() => ({
    ownerKey: acctKey,
    conversations: loadAccountConversations(acctKey)
  }));

  const [isOpen, setIsOpen] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [activeConversationId, setActiveConversationId] = useState(null);
  const [composerDraft, setComposerDraft] = useState('');

  // Immediately isolate chat state whenever authenticated account changes or logs out
  if (chatStore.ownerKey !== acctKey) {
    setChatStore({
      ownerKey: acctKey,
      conversations: loadAccountConversations(acctKey)
    });
    setActiveConversationId(null);
    setComposerDraft('');
    if (isOpen) setIsOpen(false);
    if (isMinimized) setIsMinimized(false);
  }

  const conversations = chatStore.conversations;

  const setConversations = useCallback(
    (updater) => {
      setChatStore((prev) => {
        if (prev.ownerKey !== acctKey) return prev;
        const nextList = typeof updater === 'function' ? updater(prev.conversations) : updater;
        if (acctKey) {
          try {
            localStorage.setItem(`${STORAGE_PREFIX}${acctKey}`, JSON.stringify(nextList));
          } catch (e) {
            console.warn('Failed to save chat conversations', e);
          }
        }
        return {
          ownerKey: acctKey,
          conversations: nextList
        };
      });
    },
    [acctKey]
  );

  // Total unread count
  const unreadTotal = useMemo(
    () => conversations.reduce((acc, conv) => acc + (conv.unreadCount || 0), 0),
    [conversations]
  );

  // Active conversation object
  const activeConversation = useMemo(
    () =>
      conversations.find((c) => c.id === activeConversationId) ||
      (conversations.length > 0 ? conversations[0] : null),
    [conversations, activeConversationId]
  );

  // Mark conversation as read
  const markAsRead = useCallback(
    (convId) => {
      setConversations((prev) =>
        prev.map((c) => {
          if (c.id === convId && c.unreadCount > 0) {
            return { ...c, unreadCount: 0 };
          }
          return c;
        })
      );
    },
    [setConversations]
  );

  // Open chat directly for a specific item (from card, details page, or meetup review)
  const openChatWithItem = useCallback(
    (item, options = {}) => {
      if (!user || !item) return;

      const refreshedListingSnapshot = {
        id: item.id,
        title: item.title,
        price: item.price,
        origPrice: item.origPrice,
        condition: item.condition || 'Verified',
        image: item.image || (item.photos && item.photos[0]) || null,
        category: item.category || 'General',
        meetupSpot: item.notes || item.pickupSpot || item.meetupSpot || 'Library Entrance',
        status: item.status === 'sold' ? 'Sold' : 'Available',
        sublabel: `${item.condition || 'Verified'} • ${item.category || 'Item'}`,
        dateLabel: 'Today'
      };

      const existing = conversations.find(
        (c) => String(c.listing?.id) === String(item.id)
      );

      if (existing) {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === existing.id
              ? {
                  ...c,
                  unreadCount: 0,
                  listing: { ...c.listing, ...refreshedListingSnapshot }
                }
              : c
          )
        );
        setActiveConversationId(existing.id);
        if (options?.draftText) {
          setComposerDraft(options.draftText);
        }
        setIsOpen(true);
        setIsMinimized(false);
        return;
      }

      const sellerName = item.seller || 'Campus Seller';
      const newConvId = `conv_item_${item.id}_${Date.now()}`;

      const newConversation = {
        id: newConvId,
        sellerId: item.seller_id || `seller_${item.id}`,
        participant: {
          id: item.seller_id || `seller_${item.id}`,
          name: sellerName,
          displayName: sellerName,
          roleLabel: 'Seller',
          badge: sellerName.charAt(0).toUpperCase() || 'S',
          department: item.categoryTheme === 'theme-academic' ? 'Academic Department' : 'Chitkara Campus Member',
          avatar: sellerName.charAt(0).toUpperCase() || 'S',
          avatarBg: '#70182c',
          online: true,
          verified: true,
          responseTime: '15 mins'
        },
        listing: refreshedListingSnapshot,
        unreadCount: 0,
        lastUpdated: Date.now(),
        messages: [] // Starts completely empty as user has not chatted yet
      };

      setConversations((prev) => [newConversation, ...prev]);
      setActiveConversationId(newConvId);
      if (options?.draftText) {
        setComposerDraft(options.draftText);
      }
      setIsOpen(true);
      setIsMinimized(false);
    },
    [user, conversations, setConversations]
  );

  const openConversation = useCallback(
    (convId) => {
      setActiveConversationId(convId);
      markAsRead(convId);
      setIsOpen(true);
      setIsMinimized(false);
    },
    [markAsRead]
  );

  const openInbox = useCallback(() => {
    setIsOpen(true);
    setIsMinimized(false);
  }, []);

  const closeChat = useCallback(() => {
    setIsOpen(false);
    setIsMinimized(false);
  }, []);

  const toggleChat = useCallback(() => {
    setIsOpen((prev) => !prev);
    setIsMinimized(false);
  }, []);

  const toggleMinimize = useCallback(() => {
    setIsMinimized((prev) => !prev);
  }, []);

  // SEND MESSAGE: User sends a message. NO automatic replies.
  const sendMessage = useCallback(
    (text) => {
      if (!activeConversationId || !text || !text.trim()) return;

      const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase();
      const userMsg = {
        id: `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        sender: 'user',
        senderName: 'You',
        timestamp: timeStr,
        date: 'Today',
        type: 'text',
        text: text.trim(),
        readReceipt: 'Sent'
      };

      setConversations((prev) =>
        prev.map((c) => {
          if (c.id === activeConversationId) {
            return {
              ...c,
              lastUpdated: Date.now(),
              messages: [...c.messages, userMsg]
            };
          }
          return c;
        })
      );
      setComposerDraft('');
    },
    [activeConversationId, setConversations]
  );

  // Toggle reaction on a message (e.g. ❤️ or 👍)
  const toggleReaction = useCallback(
    (messageId, emoji) => {
      if (!activeConversationId) return;

      setConversations((prev) =>
        prev.map((c) => {
          if (c.id === activeConversationId) {
            return {
              ...c,
              messages: c.messages.map((m) => {
                if (m.id === messageId) {
                  const current = m.reactions || [];
                  const hasEmoji = current.includes(emoji);
                  const next = hasEmoji ? current.filter((e) => e !== emoji) : [...current, emoji];
                  return { ...m, reactions: next };
                }
                return m;
              })
            };
          }
          return c;
        })
      );
    },
    [activeConversationId, setConversations]
  );

  const clearAllChats = useCallback(() => {
    setConversations([]);
    setActiveConversationId(null);
    setIsOpen(false);
    setComposerDraft('');
    if (acctKey) {
      try {
        localStorage.removeItem(`${STORAGE_PREFIX}${acctKey}`);
      } catch {
        // Ignore storage removal errors
      }
    }
  }, [acctKey, setConversations]);

  const chatValue = useMemo(
    () => ({
      conversations,
      activeConversation,
      activeConversationId,
      isOpen,
      isMinimized,
      unreadTotal,
      composerDraft,
      setComposerDraft,
      openChatWithItem,
      openConversation,
      openInbox,
      closeChat,
      toggleChat,
      toggleMinimize,
      sendMessage,
      toggleReaction,
      clearAllChats
    }),
    [
      conversations,
      activeConversation,
      activeConversationId,
      isOpen,
      isMinimized,
      unreadTotal,
      composerDraft,
      openChatWithItem,
      openConversation,
      openInbox,
      closeChat,
      toggleChat,
      toggleMinimize,
      sendMessage,
      toggleReaction,
      clearAllChats
    ]
  );

  return (
    <ChatContext.Provider value={chatValue}>
      {children}
    </ChatContext.Provider>
  );
}
