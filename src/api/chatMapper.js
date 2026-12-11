/**
 * Centralized translation between M5 backend messaging DTOs and UniMart's
 * existing ChatContext / ChatModal UI contract.
 *
 * All database BIGINT identifiers are preserved as trimmed strings end-to-end
 * to avoid IEEE-754 precision loss. Ownership is always determined via server
 * user IDs rather than display names.
 */

export const MAX_CHAT_MESSAGE_LENGTH = 1000;
export const SUPPORTED_CHAT_REACTIONS = ['❤️', '👍', '😊', '👏', '🔥'];

export function toIdStr(value) {
  if (value === null || value === undefined) return '';
  const trimmed = String(value).trim();
  return trimmed;
}

function compareDescId(aId, bId) {
  const a = toIdStr(aId);
  const b = toIdStr(bId);
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const diff = BigInt(b) - BigInt(a);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  }
  return b.localeCompare(a);
}

export function formatServerTime(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatServerDateDivider(isoString) {
  if (!isoString) return 'Recent';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return 'Recent';

  const now = new Date();
  const startOfDay = (dt) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';

  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  }).format(d);
}

export function formatConversationActivityTime(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';

  const now = new Date();
  const startOfDay = (dt) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);

  if (diffDays === 0) {
    return formatServerTime(isoString);
  }
  if (diffDays === 1) return 'Yesterday';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric'
  }).format(d);
}

export function buildShortName(fullName) {
  const clean = String(fullName || '').trim();
  if (!clean) return 'Student';
  const parts = clean.split(/\s+/);
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1].charAt(0)}.`;
}

export function mapBackendMessage(rawMsg, currentUserId, otherParticipantLastReadSeq = 0) {
  if (!rawMsg) return null;
  const id = toIdStr(rawMsg.id);
  const conversationId = toIdStr(rawMsg.conversationId ?? rawMsg.conversation_id);
  const senderId = toIdStr(rawMsg.senderId ?? rawMsg.sender_id);
  const viewerId = toIdStr(currentUserId);
  const conversationSeq = Number(rawMsg.conversationSeq ?? rawMsg.conversation_seq ?? 0);
  const isMine =
    rawMsg.isMine !== undefined
      ? Boolean(rawMsg.isMine)
      : senderId !== '' && viewerId !== '' && senderId === viewerId;

  const createdAt = rawMsg.createdAt ?? rawMsg.created_at ?? null;
  const deletedForEveryone = Boolean(rawMsg.deletedForEveryone ?? rawMsg.deleted_for_everyone);
  const reactionCounts =
    !deletedForEveryone && rawMsg.reactionCounts && typeof rawMsg.reactionCounts === 'object'
      ? { ...rawMsg.reactionCounts }
      : {};
  const reactions = !deletedForEveryone && Array.isArray(rawMsg.reactions) ? [...rawMsg.reactions] : [];
  const myReactions =
    !deletedForEveryone && Array.isArray(rawMsg.myReactions) ? rawMsg.myReactions.slice(0, 1) : [];
  const rawReply = !deletedForEveryone && rawMsg.replyTo && typeof rawMsg.replyTo === 'object'
    ? rawMsg.replyTo
    : null;
  const replyTo = rawReply?.messageId
    ? {
        messageId: toIdStr(rawReply.messageId),
        conversationSeq: Number(rawReply.conversationSeq ?? 0),
        senderId: toIdStr(rawReply.senderId),
        senderName: rawReply.senderName || 'Student',
        status: rawReply.status || 'available',
        preview: typeof rawReply.preview === 'string' ? rawReply.preview : ''
      }
    : null;
  const editedAt = !deletedForEveryone ? rawMsg.editedAt ?? rawMsg.edited_at ?? null : null;
  const isEdited = !deletedForEveryone && Boolean(rawMsg.isEdited ?? editedAt);
  const bodyText = deletedForEveryone ? '' : typeof rawMsg.body === 'string' ? rawMsg.body : '';

  let readReceipt = null;
  let isReadByRecipient = false;
  if (isMine) {
    if (
      rawMsg.readReceipt === 'Read' ||
      rawMsg.isReadByRecipient === true ||
      (Number.isFinite(Number(otherParticipantLastReadSeq)) &&
        conversationSeq > 0 &&
        Number(otherParticipantLastReadSeq) >= conversationSeq)
    ) {
      readReceipt = 'Read';
      isReadByRecipient = true;
    } else {
      readReceipt = rawMsg.readReceipt || 'Sent';
    }
  }

  return {
    id,
    conversationId,
    senderId,
    sender: isMine ? 'user' : 'seller',
    senderName: rawMsg.senderName || 'Student',
    isMine,
    conversationSeq,
    reactionRev: Number(rawMsg.reactionRev ?? 0),
    mutationRev: Number(rawMsg.mutationRev ?? rawMsg.reactionRev ?? 0),
    clientMessageId: rawMsg.clientMessageId ? String(rawMsg.clientMessageId) : null,
    type: rawMsg.type || 'text',
    body: bodyText,
    text: bodyText,
    deletedForEveryone,
    deletedAt: deletedForEveryone ? rawMsg.deletedAt ?? null : null,
    editedAt,
    editedAtMs: !deletedForEveryone ? Number(rawMsg.editedAtMs ?? 0) : 0,
    isEdited,
    replyTo,
    createdAt,
    timestamp: formatServerTime(createdAt),
    date: formatServerDateDivider(createdAt),
    readReceipt,
    isReadByRecipient,
    reactions,
    myReactions,
    reactionCounts,
    deliveryStatus: 'sent'
  };
}

export function mapBackendConversation(rawConv, currentUserId) {
  if (!rawConv) return null;
  const id = toIdStr(rawConv.id);
  const listingId = toIdStr(rawConv.listingId ?? rawConv.listing_id);
  const buyerId = toIdStr(rawConv.buyerId ?? rawConv.buyer_id);
  const sellerId = toIdStr(rawConv.sellerId ?? rawConv.seller_id);
  const viewerId = toIdStr(currentUserId);
  const isViewerBuyer = viewerId !== '' && buyerId !== '' && viewerId === buyerId;

  const rawParticipant = rawConv.participant || {};
  const participantName = rawParticipant.displayName || rawParticipant.name || 'Student';
  const participant = {
    id: toIdStr(rawParticipant.id || (isViewerBuyer ? sellerId : buyerId)),
    name: participantName,
    displayName: participantName,
    shortName: buildShortName(participantName),
    department: rawParticipant.department || null,
    roleLabel: rawParticipant.roleLabel || (isViewerBuyer ? 'Seller' : 'Buyer'),
    avatar: rawParticipant.avatar || participantName.charAt(0).toUpperCase(),
    badge: rawParticipant.badge || null,
    accountStatus: rawParticipant.accountStatus || 'active'
  };

  const rawListing = rawConv.listing || {};
  const listingStatus = rawListing.status || 'approved';
  const listingRemoved = Boolean(rawListing.removed) || listingStatus === 'removed';
  const listingUnavailable =
    Boolean(rawListing.unavailable) ||
    listingRemoved ||
    (listingStatus !== 'approved' && listingStatus !== 'available');

  const listing = {
    id: toIdStr(rawListing.id || listingId),
    title: rawListing.title || 'Campus Listing',
    price: rawListing.price !== undefined && rawListing.price !== null ? Number(rawListing.price) : null,
    origPrice:
      rawListing.origPrice !== undefined && rawListing.origPrice !== null
        ? Number(rawListing.origPrice)
        : null,
    condition: rawListing.condition || null,
    category_id: rawListing.category_id || null,
    category: rawListing.category || null,
    subcategory_id: rawListing.subcategory_id || null,
    subcategory: rawListing.subcategory || null,
    meetupSpot: rawListing.meetupSpot || null,
    image: rawListing.image || rawListing.thumb || null,
    thumb: rawListing.thumb || rawListing.image || null,
    status: listingStatus,
    availability: rawListing.availability || listingStatus,
    unavailable: listingUnavailable,
    removed: listingRemoved,
    canViewDetails:
      rawListing.canViewDetails !== undefined ? Boolean(rawListing.canViewDetails) : !listingRemoved,
    canSendMessages:
      rawListing.canSendMessages !== undefined
        ? Boolean(rawListing.canSendMessages)
        : rawConv.canSendMessages !== undefined
          ? Boolean(rawConv.canSendMessages)
          : !listingRemoved
  };

  const rawLastMsg = rawConv.lastMessage || null;
  const lastActivityAt = rawConv.lastActivityAt || rawConv.lastMessageAt || rawConv.createdAt || null;
  const activityLabel = formatConversationActivityTime(lastActivityAt);
  listing.dateLabel = activityLabel;
  listing.sublabel = listing.category || 'Campus Marketplace';
  const lastMessage = rawLastMsg
    ? {
        id: toIdStr(rawLastMsg.id),
        conversationSeq: Number(rawLastMsg.conversationSeq ?? 0),
        senderId: toIdStr(rawLastMsg.senderId),
        isMine:
          rawLastMsg.isMine !== undefined
            ? Boolean(rawLastMsg.isMine)
            : viewerId !== '' && toIdStr(rawLastMsg.senderId) === viewerId,
        body: rawLastMsg.preview ?? rawLastMsg.body ?? '',
        text: rawLastMsg.preview ?? rawLastMsg.body ?? '',
        preview: rawLastMsg.preview ?? rawLastMsg.body ?? '',
        deletedForEveryone: Boolean(rawLastMsg.deletedForEveryone),
        createdAt: rawLastMsg.createdAt || lastActivityAt,
        timestamp: formatServerTime(rawLastMsg.createdAt || lastActivityAt),
        reactions: []
      }
    : null;

  const canSendMessages =
    rawConv.canSendMessages !== undefined ? Boolean(rawConv.canSendMessages) : listing.canSendMessages;

  return {
    id,
    listingId: listing.id || listingId,
    buyerId,
    sellerId,
    isViewerBuyer,
    participant,
    listing,
    unreadCount: Math.max(0, Number(rawConv.unreadCount ?? 0)),
    lastMessageSeq: Number(rawConv.lastMessageSeq ?? 0),
    lastReactionRev: Number(rawConv.lastReactionRev ?? 0),
    lastMutationRev: Number(rawConv.lastMutationRev ?? rawConv.lastReactionRev ?? 0),
    clearedThroughSeq: Math.max(0, Number(rawConv.clearedThroughSeq ?? 0)),
    archived: Boolean(rawConv.archived),
    archivedAt: rawConv.archived ? rawConv.archivedAt || null : null,
    myLastReadSeq: Number(rawConv.myLastReadSeq ?? 0),
    otherParticipantLastReadSeq: Number(rawConv.otherParticipantLastReadSeq ?? 0),
    lastMessage,
    lastMessagePreview: rawConv.lastMessagePreview || lastMessage?.preview || '',
    lastMessageAt: rawConv.lastMessageAt || null,
    lastActivityAt,
    activityTimeLabel: formatConversationActivityTime(lastActivityAt),
    canSendMessages,
    sendDisabledReason: rawConv.sendDisabledReason || null,
    createdAt: rawConv.createdAt || null,
    updatedAt: rawConv.updatedAt || null
  };
}

export function sortConversationsDeterministic(conversations = []) {
  return [...conversations].sort((a, b) => {
    const tsA = Date.parse(a?.lastActivityAt || a?.lastMessageAt || a?.createdAt || 0) || 0;
    const tsB = Date.parse(b?.lastActivityAt || b?.lastMessageAt || b?.createdAt || 0) || 0;
    if (tsB !== tsA) return tsB - tsA;
    return compareDescId(a?.id, b?.id);
  });
}

export function mergeBackendMessages(
  existing = [],
  incoming = [],
  otherParticipantLastReadSeq = 0,
  { preserveReactionForMessage } = {}
) {
  const byKey = new Map();
  const addOrUpdate = (msg, fromIncoming = false) => {
    if (!msg) return;
    const key = msg.id ? `id:${msg.id}` : `client:${msg.clientMessageId || ''}`;
    const prev = byKey.get(key);
    const merged = prev ? { ...prev, ...msg } : { ...msg };
    if (fromIncoming && prev) {
      if (prev.deletedForEveryone && !msg.deletedForEveryone) {
        merged.deletedForEveryone = true;
        merged.body = '';
        merged.text = '';
        merged.reactions = [];
        merged.myReactions = [];
        merged.reactionCounts = {};
        merged.replyTo = null;
        merged.isEdited = false;
        merged.editedAt = null;
        merged.mutationRev = Math.max(Number(prev.mutationRev || 0), Number(msg.mutationRev || 0));
      } else if (
        !msg.deletedForEveryone &&
        Number(prev.mutationRev || 0) > Number(msg.mutationRev || 0)
      ) {
        merged.body = prev.body;
        merged.text = prev.text;
        merged.editedAt = prev.editedAt;
        merged.isEdited = prev.isEdited;
        merged.mutationRev = prev.mutationRev;
        merged.reactions = Array.isArray(prev.reactions) ? [...prev.reactions] : [];
        merged.myReactions = Array.isArray(prev.myReactions) ? [...prev.myReactions] : [];
        merged.reactionCounts = prev.reactionCounts ? { ...prev.reactionCounts } : {};
      }
    }
    if (
      fromIncoming &&
      prev &&
      !merged.deletedForEveryone &&
      typeof preserveReactionForMessage === 'function' &&
      preserveReactionForMessage(merged.id)
    ) {
      merged.reactions = Array.isArray(prev.reactions) ? [...prev.reactions] : [];
      merged.myReactions = Array.isArray(prev.myReactions) ? [...prev.myReactions] : [];
      merged.reactionCounts = prev.reactionCounts ? { ...prev.reactionCounts } : {};
    }
    if (
      merged.isMine &&
      Number.isFinite(Number(otherParticipantLastReadSeq)) &&
      merged.conversationSeq > 0 &&
      Number(otherParticipantLastReadSeq) >= merged.conversationSeq
    ) {
      merged.readReceipt = 'Read';
      merged.isReadByRecipient = true;
    }
    byKey.set(key, merged);
  };

  existing.forEach((m) => addOrUpdate(m, false));
  incoming.forEach((m) => addOrUpdate(m, true));

  return Array.from(byKey.values()).sort((a, b) => {
    const seqA = Number(a.conversationSeq || 0);
    const seqB = Number(b.conversationSeq || 0);
    if (seqA !== seqB) return seqA - seqB;
    const idCompare = compareDescId(b.id, a.id);
    return idCompare;
  });
}

/**
 * Compute highest contiguous incorporated sequence starting from the first
 * incorporated page, never advancing past an unretrieved sequence gap.
 */
export function computeContiguousSeq(messages = [], currentContiguousSeq = 0) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return Number(currentContiguousSeq || 0);
  }
  const sortedSeqs = messages
    .map((m) => Number(m.conversationSeq || 0))
    .filter((s) => Number.isFinite(s) && s > 0)
    .sort((a, b) => a - b);

  if (sortedSeqs.length === 0) {
    return Number(currentContiguousSeq || 0);
  }

  let contiguous = Number(currentContiguousSeq || 0);
  if (contiguous <= 0) {
    // Initial window anchor: contiguous from the tail of the latest fetched window
    contiguous = sortedSeqs[sortedSeqs.length - 1];
    return contiguous;
  }

  for (const seq of sortedSeqs) {
    if (seq <= contiguous) continue;
    if (seq === contiguous + 1) {
      contiguous = seq;
    } else {
      break;
    }
  }
  return contiguous;
}
