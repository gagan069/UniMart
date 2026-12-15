/**
 * UniMart Cloud Mode — Messaging Validation, Deterministic Identity & DTO Projection
 *
 * Mirrors backend/src/main/java/com/unimart/messaging/MessagingValidator.java,
 * ConversationRecord.java, and MessageRecord.java cleanly for Cloud Firestore.
 */

import crypto from 'node:crypto';
import { ApiError } from './httpUtils.js';
import { categoryNameOrDefault, subcategoryNameOrNull } from './listingCatalog.js';
import { validateCloudId } from './listingValidators.js';

export const MAX_MESSAGE_LENGTH = 1000;
export const DEFAULT_CONVERSATIONS_PAGE_SIZE = 20;
export const MAX_CONVERSATIONS_PAGE_SIZE = 50;
export const DEFAULT_MESSAGES_PAGE_SIZE = 40;
export const MAX_MESSAGES_PAGE_SIZE = 100;
export const PREVIEW_MAX_LENGTH = 120;
export const MAX_SIGNAL_RECENT_CHANGES = 20;

export const SUPPORTED_REACTIONS = ['❤️', '👍', '😊', '👏', '🔥'];
const SUPPORTED_REACTION_SET = new Set(SUPPORTED_REACTIONS);
const CLIENT_MESSAGE_ID_REGEX = /^[A-Za-z0-9._:-]{1,64}$/;

const PARTICIPANT_INJECTION_KEYS = [
  'buyerId',
  'buyer_id',
  'sellerId',
  'seller_id',
  'senderId',
  'sender_id',
  'recipientId',
  'recipient_id'
];

const SENDER_INJECTION_KEYS = ['senderId', 'sender_id', 'conversationId', 'conversation_id'];

export function validateConversationId(rawId) {
  return validateCloudId(rawId, 'INVALID_CONVERSATION_ID', 'Conversation ID');
}

export function validateMessageId(rawId) {
  return validateCloudId(rawId, 'INVALID_MESSAGE_ID', 'Message ID');
}

export function validateOptionalReplyToMessageId(rawId) {
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
    return null;
  }
  return validateCloudId(rawId, 'INVALID_REPLY_TARGET', 'Referenced message ID');
}

export function validateDeleteScope(rawScope, fallback = 'me') {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === '') {
    return fallback;
  }
  const normalized = String(rawScope).trim().toLowerCase();
  if (normalized === 'me' || normalized === 'everyone') {
    return normalized;
  }
  throw ApiError.badRequest('INVALID_DELETE_SCOPE', "Delete scope must be 'me' or 'everyone'.");
}

export function validateArchiveFlag(rawArchived) {
  if (typeof rawArchived !== 'boolean') {
    throw ApiError.badRequest('INVALID_ARCHIVE_FLAG', "Field 'archived' must be a boolean.");
  }
  return rawArchived;
}

export function rejectParticipantInjection(body) {
  if (!body || typeof body !== 'object') return;
  for (const key of PARTICIPANT_INJECTION_KEYS) {
    if (key in body && body[key] !== undefined && body[key] !== null) {
      throw ApiError.badRequest(
        'PARTICIPANT_INJECTION_FORBIDDEN',
        'Conversation participants are derived exclusively from your verified session and the listing owner.'
      );
    }
  }
}

export function rejectSenderInjection(body) {
  if (!body || typeof body !== 'object') return;
  for (const key of SENDER_INJECTION_KEYS) {
    if (key in body && body[key] !== undefined && body[key] !== null) {
      throw ApiError.badRequest(
        'SENDER_INJECTION_FORBIDDEN',
        'Message sender and conversation are derived exclusively from the verified session and route.'
      );
    }
  }
}

export function validateMessageType(rawType) {
  if (rawType === undefined || rawType === null || String(rawType).trim() === '') {
    return 'text';
  }
  const normalized = String(rawType).trim().toLowerCase();
  if (normalized !== 'text') {
    throw ApiError.badRequest('UNSUPPORTED_MESSAGE_TYPE', 'Only plain text messages are supported.');
  }
  return 'text';
}

export function validateClientMessageId(rawId) {
  if (typeof rawId !== 'string' || !rawId.trim()) {
    throw ApiError.badRequest('INVALID_CLIENT_MESSAGE_ID', 'A valid clientMessageId is required.');
  }
  const trimmed = rawId.trim();
  if (!CLIENT_MESSAGE_ID_REGEX.test(trimmed)) {
    throw ApiError.badRequest(
      'INVALID_CLIENT_MESSAGE_ID',
      'clientMessageId must be 1-64 characters using letters, digits, ., _, :, or -.'
    );
  }
  return trimmed;
}

export function validateMessageBody(rawBody) {
  if (typeof rawBody !== 'string') {
    throw ApiError.badRequest('INVALID_MESSAGE', 'Message body must be plain text.');
  }
  if (rawBody.includes('\0')) {
    throw ApiError.badRequest('INVALID_MESSAGE', 'Message contains unsupported null characters.');
  }
  const normalized = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.trim().length === 0) {
    throw ApiError.badRequest('EMPTY_MESSAGE', 'Message cannot be empty.');
  }
  if (normalized.length > MAX_MESSAGE_LENGTH) {
    throw ApiError.badRequest(
      'MESSAGE_TOO_LONG',
      `Message cannot exceed ${MAX_MESSAGE_LENGTH} characters.`
    );
  }
  return normalized;
}

export function validateReactionEmoji(rawEmoji) {
  if (typeof rawEmoji !== 'string' || !rawEmoji.trim()) {
    throw ApiError.badRequest('UNSUPPORTED_REACTION', 'Unsupported reaction emoji.');
  }
  let normalized = rawEmoji.trim();
  if (normalized === '\u2764') {
    normalized = '❤️';
  }
  if (!SUPPORTED_REACTION_SET.has(normalized)) {
    throw ApiError.badRequest('UNSUPPORTED_REACTION', 'Unsupported reaction emoji.');
  }
  return normalized;
}

export function validateReactionAction(rawAction) {
  if (rawAction === undefined || rawAction === null || String(rawAction).trim() === '') {
    return 'toggle';
  }
  const normalized = String(rawAction).trim().toLowerCase();
  if (normalized === 'add' || normalized === 'set') return 'set';
  if (normalized === 'remove') return 'remove';
  if (normalized === 'toggle') return 'toggle';
  throw ApiError.badRequest(
    'INVALID_REACTION_ACTION',
    "Reaction action must be 'set', 'add', 'remove', or 'toggle'."
  );
}

export function buildPreview(body) {
  if (!body || typeof body !== 'string') return '';
  const collapsed = body.replace(/[\r\n\t]+/g, ' ').trim();
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= PREVIEW_MAX_LENGTH) {
    return collapsed;
  }
  return `${codePoints.slice(0, PREVIEW_MAX_LENGTH - 3).join('')}...`;
}

export function buildConversationId(listingId, buyerUid, sellerUid) {
  const digest = crypto
    .createHash('sha256')
    .update(`${String(listingId)}|${String(buyerUid)}|${String(sellerUid)}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `conv_${digest}`;
}

export function buildIdempotencyDocId(senderUid, clientMessageId) {
  return crypto
    .createHash('sha256')
    .update(`${String(senderUid)}|${String(clientMessageId)}`, 'utf8')
    .digest('hex');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function buildMessageDocId(seq) {
  return String(seq).padStart(10, '0');
}

export function aggregateReactions(reactionsByUser, viewerUid) {
  const counts = {};
  let viewerEmoji = null;
  const viewerIdStr = viewerUid ? String(viewerUid) : '';

  if (reactionsByUser && typeof reactionsByUser === 'object') {
    for (const [uid, entry] of Object.entries(reactionsByUser)) {
      const emoji = entry?.emoji;
      if (!emoji || !SUPPORTED_REACTION_SET.has(emoji)) continue;
      counts[emoji] = (counts[emoji] || 0) + 1;
      if (viewerIdStr && String(uid) === viewerIdStr) {
        viewerEmoji = emoji;
      }
    }
  }

  const orderedCounts = {};
  const orderedReactions = [];
  for (const emoji of SUPPORTED_REACTIONS) {
    if (counts[emoji] > 0) {
      orderedReactions.push(emoji);
      orderedCounts[emoji] = counts[emoji];
    }
  }
  for (const [emoji, count] of Object.entries(counts)) {
    if (!orderedCounts[emoji] && count > 0) {
      orderedReactions.push(emoji);
      orderedCounts[emoji] = count;
    }
  }

  return {
    reactions: orderedReactions,
    myReactions: viewerEmoji ? [viewerEmoji] : [],
    reactionCounts: orderedCounts
  };
}

export function toMessageDto(
  msgDoc,
  viewerUid,
  otherParticipantLastReadSeq = 0,
  { replyPreview = null } = {}
) {
  const viewerIdStr = viewerUid ? String(viewerUid) : '';
  const senderIdStr = String(msgDoc.senderId || '');
  const isMine = viewerIdStr !== '' && senderIdStr === viewerIdStr;
  const conversationSeq = Number(msgDoc.conversationSeq || 0);
  const isReadByRecipient = isMine && conversationSeq <= Number(otherParticipantLastReadSeq || 0);
  const readReceipt = isMine ? (isReadByRecipient ? 'Read' : 'Sent') : null;
  const isDeletedForEveryone = Boolean(msgDoc.deletedForEveryone);
  const { reactions, myReactions, reactionCounts } = isDeletedForEveryone
    ? { reactions: [], myReactions: [], reactionCounts: {} }
    : aggregateReactions(msgDoc.reactionsByUser, viewerIdStr);

  return {
    id: String(msgDoc.id),
    conversationId: String(msgDoc.conversationId),
    conversation_id: String(msgDoc.conversationId),
    senderId: senderIdStr,
    sender_id: senderIdStr,
    senderName: msgDoc.senderName || 'Student',
    isMine,
    conversationSeq,
    reactionRev: Number(msgDoc.reactionRev || 0),
    mutationRev: Number(msgDoc.mutationRev ?? msgDoc.reactionRev ?? 0),
    clientMessageId: msgDoc.clientMessageId || null,
    type: msgDoc.messageType || 'text',
    body: isDeletedForEveryone ? '' : typeof msgDoc.body === 'string' ? msgDoc.body : '',
    deletedForEveryone: isDeletedForEveryone,
    deletedAt: isDeletedForEveryone ? msgDoc.deletedAt || null : null,
    editedAt: isDeletedForEveryone ? null : msgDoc.editedAt || null,
    editedAtMs: isDeletedForEveryone ? 0 : Number(msgDoc.editedAtMs || 0),
    isEdited: !isDeletedForEveryone && Boolean(msgDoc.editedAt),
    replyTo: isDeletedForEveryone ? null : replyPreview || null,
    createdAt: msgDoc.createdAt || null,
    updatedAtMs: Number(msgDoc.updatedAtMs || msgDoc.createdAtMs || 0),
    readReceipt,
    isReadByRecipient: isMine ? isReadByRecipient : null,
    reactions,
    myReactions,
    reactionCounts
  };
}

export function resolveMessagingPermission(listingDoc, otherUserDoc) {
  if (!listingDoc || listingDoc.isDeleted) {
    return {
      allowed: false,
      code: 'LISTING_REMOVED',
      reason: listingDoc?.removalReason
        ? 'This listing was removed by moderation. Message history remains available.'
        : 'This listing was deleted by the seller. Message history remains available.'
    };
  }
  if (listingDoc.status !== 'approved' && listingDoc.status !== 'sold') {
    return {
      allowed: false,
      code: 'LISTING_UNAVAILABLE',
      reason: 'This listing is currently unavailable for messaging.'
    };
  }
  if (!otherUserDoc || otherUserDoc.accountStatus !== 'active' || otherUserDoc.emailVerified !== true) {
    return {
      allowed: false,
      code: 'PARTICIPANT_UNAVAILABLE',
      reason: "The other participant's account is currently unavailable."
    };
  }
  return { allowed: true, code: null, reason: null };
}

function buildSafeListingCompanion(listingId, listingDoc, viewerIsBuyer, sendAllowed) {
  if (!listingDoc || listingDoc.isDeleted) {
    return {
      id: String(listingId),
      title: listingDoc?.removalReason ? 'Removed Listing' : 'Deleted Listing',
      price: null,
      origPrice: null,
      condition: null,
      category_id: null,
      category: null,
      subcategory_id: null,
      subcategory: null,
      meetupSpot: null,
      image: null,
      thumb: null,
      status: 'removed',
      availability: 'removed',
      unavailable: true,
      removed: true,
      canViewDetails: false,
      canSendMessages: false
    };
  }

  const isSold = listingDoc.status === 'sold';
  const isApproved = listingDoc.status === 'approved';
  const viewerCanAccessPrivate = !viewerIsBuyer;

  if (!isApproved && !isSold && !viewerCanAccessPrivate) {
    return {
      id: String(listingId),
      title: 'Unavailable Listing',
      price: null,
      origPrice: null,
      condition: null,
      category_id: null,
      category: null,
      subcategory_id: null,
      subcategory: null,
      meetupSpot: null,
      image: null,
      thumb: null,
      status: 'unavailable',
      availability: 'unavailable',
      unavailable: true,
      removed: false,
      canViewDetails: false,
      canSendMessages: false
    };
  }

  const photos = Array.isArray(listingDoc.photos) ? listingDoc.photos : [];
  const primaryPhoto = photos[0] || null;
  const primaryPhotoId = primaryPhoto?.id ? String(primaryPhoto.id) : null;
  const photoAccessible = Boolean(primaryPhotoId) && (isApproved || viewerCanAccessPrivate);
  const imageUrl = photoAccessible
    ? `/api/listings/${encodeURIComponent(String(listingId))}/photos/${encodeURIComponent(primaryPhotoId)}`
    : null;
  const thumbUrl = photoAccessible
    ? primaryPhoto?.thumbnailStorageKey
      ? `${imageUrl}?variant=thumb`
      : imageUrl
    : null;

  const categoryId = listingDoc.categoryId || 'other';
  const subcategoryId = listingDoc.subcategoryId || null;

  return {
    id: String(listingId),
    title: listingDoc.title || 'Campus Listing',
    price: listingDoc.price !== undefined && listingDoc.price !== null ? Number(listingDoc.price) : null,
    origPrice:
      listingDoc.originalPrice !== undefined && listingDoc.originalPrice !== null
        ? Number(listingDoc.originalPrice)
        : null,
    condition: listingDoc.condition || null,
    category_id: categoryId,
    category: categoryNameOrDefault(categoryId),
    subcategory_id: subcategoryId,
    subcategory: subcategoryNameOrNull(categoryId, subcategoryId),
    meetupSpot: listingDoc.meetupSpot || null,
    image: imageUrl,
    thumb: thumbUrl,
    status: listingDoc.status,
    availability: isApproved ? 'available' : isSold ? 'sold' : listingDoc.status,
    unavailable: !isApproved && !isSold,
    removed: false,
    canViewDetails: isApproved || viewerCanAccessPrivate,
    canSendMessages: sendAllowed
  };
}

export function toConversationDto(
  convDoc,
  listingDoc,
  otherUserDoc,
  viewerUid,
  userInboxDoc = null
) {
  const viewerIdStr = String(viewerUid);
  const buyerIdStr = String(convDoc.buyerId);
  const sellerIdStr = String(convDoc.sellerId);
  const viewerIsBuyer = viewerIdStr === buyerIdStr;
  const otherId = viewerIsBuyer ? sellerIdStr : buyerIdStr;

  const rawOtherName =
    otherUserDoc?.name ||
    (viewerIsBuyer ? convDoc.sellerName : convDoc.buyerName) ||
    'Campus Member';
  const safeOtherName = String(rawOtherName).trim() || 'Campus Member';
  const safeOtherDept =
    String(
      otherUserDoc?.department ||
        (viewerIsBuyer ? convDoc.sellerDepartment : convDoc.buyerDepartment) ||
        ''
    ).trim() || 'Chitkara Campus Member';
  const otherStatus = otherUserDoc?.accountStatus || 'unavailable';
  const avatarChar = safeOtherName.charAt(0).toUpperCase() || 'S';

  const permission = resolveMessagingPermission(listingDoc, otherUserDoc);
  const myLastReadSeq = viewerIsBuyer
    ? Number(convDoc.buyerLastReadSeq || 0)
    : Number(convDoc.sellerLastReadSeq || 0);
  const otherParticipantLastReadSeq = viewerIsBuyer
    ? Number(convDoc.sellerLastReadSeq || 0)
    : Number(convDoc.buyerLastReadSeq || 0);
  const unreadCount = viewerIsBuyer
    ? Number(convDoc.buyerUnreadCount || 0)
    : Number(convDoc.sellerUnreadCount || 0);

  const clearedThroughSeq = Math.max(0, Number(userInboxDoc?.clearedThroughSeq || 0));
  const archived = Boolean(userInboxDoc?.archived);
  const archivedAt = archived ? userInboxDoc?.archivedAt || null : null;
  const convLastMessageSeq = Number(convDoc.lastMessageSeq || 0);

  let effectivePreview = convDoc.lastMessagePreview || '';
  let effectiveDeleted = Boolean(convDoc.lastMessageDeleted);
  let showLastMessage = Boolean(convDoc.lastMessageId) && convLastMessageSeq > clearedThroughSeq;

  if (showLastMessage) {
    if (
      userInboxDoc &&
      userInboxDoc.customLastMessageSeq !== undefined &&
      userInboxDoc.customLastMessageSeq !== null &&
      Number(userInboxDoc.customLastMessageSeq) === convLastMessageSeq
    ) {
      effectivePreview = userInboxDoc.customLastMessagePreview || '';
      effectiveDeleted = Boolean(userInboxDoc.customLastMessageDeleted);
      if (!effectivePreview && !effectiveDeleted) {
        showLastMessage = false;
      }
    } else if (effectiveDeleted) {
      effectivePreview = 'This message was deleted.';
    }
  } else {
    effectivePreview = '';
    effectiveDeleted = false;
  }

  const lastMessage = showLastMessage
    ? {
        id: String(convDoc.lastMessageId),
        conversationSeq: convLastMessageSeq,
        senderId: String(convDoc.lastMessageSenderId || ''),
        isMine: String(convDoc.lastMessageSenderId || '') === viewerIdStr,
        preview: effectivePreview,
        deletedForEveryone: effectiveDeleted,
        createdAt: convDoc.lastMessageAt || null
      }
    : null;

  return {
    id: String(convDoc.id),
    listingId: String(convDoc.listingId),
    listing_id: String(convDoc.listingId),
    buyerId: buyerIdStr,
    buyer_id: buyerIdStr,
    sellerId: sellerIdStr,
    seller_id: sellerIdStr,
    participant: {
      id: otherId,
      name: safeOtherName,
      displayName: safeOtherName,
      department: safeOtherDept,
      roleLabel: viewerIsBuyer ? 'Seller' : 'Buyer',
      avatar: avatarChar,
      badge: avatarChar,
      accountStatus: otherStatus
    },
    listing: buildSafeListingCompanion(
      convDoc.listingId,
      listingDoc,
      viewerIsBuyer,
      permission.allowed
    ),
    unreadCount: Math.max(0, unreadCount),
    lastMessageSeq: convLastMessageSeq,
    lastReactionRev: Number(convDoc.lastReactionRev || 0),
    lastMutationRev: Number(convDoc.lastMutationRev ?? convDoc.lastReactionRev ?? 0),
    clearedThroughSeq,
    archived,
    archivedAt,
    myLastReadSeq,
    otherParticipantLastReadSeq,
    lastMessage,
    lastMessagePreview: showLastMessage ? effectivePreview || null : null,
    lastMessageAt: showLastMessage ? convDoc.lastMessageAt || null : null,
    lastActivityAt: convDoc.lastActivityAt || convDoc.createdAt || null,
    canSendMessages: permission.allowed,
    sendDisabledReason: permission.reason,
    createdAt: convDoc.createdAt || null,
    updatedAt: convDoc.updatedAt || null
  };
}

/**
 * Merges an update patch into a user's `chatSignals/inbox` document, keeping `recentChanges`
 * strictly bounded to the `MAX_SIGNAL_RECENT_CHANGES` (20) most recently updated threads
 * and containing zero private message bodies, emails, or student IDs.
 */
export function buildUpdatedSignalData(existingSignal, convId, patch = {}, nowMs = Date.now()) {
  const prev = existingSignal && typeof existingSignal === 'object' ? existingSignal : {};
  const prevMap =
    prev.recentChanges && typeof prev.recentChanges === 'object' ? { ...prev.recentChanges } : {};
  const cid = String(convId);
  const existingEntry =
    prevMap[cid] && typeof prevMap[cid] === 'object' ? prevMap[cid] : {};

  prevMap[cid] = {
    lastMessageSeq: Math.max(
      Number(existingEntry.lastMessageSeq || 0),
      Number(patch.lastMessageSeq || 0)
    ),
    lastReactionAtMs: Math.max(
      Number(existingEntry.lastReactionAtMs || 0),
      Number(patch.lastReactionAtMs || 0)
    ),
    lastReactionRev: Math.max(
      Number(existingEntry.lastReactionRev || 0),
      Number(patch.lastReactionRev || 0)
    ),
    lastMutationRev: Math.max(
      Number(existingEntry.lastMutationRev || 0),
      Number(patch.lastMutationRev || 0)
    ),
    clearedThroughSeq: Math.max(
      Number(existingEntry.clearedThroughSeq || 0),
      Number(patch.clearedThroughSeq || 0)
    ),
    hiddenRev: Math.max(
      Number(existingEntry.hiddenRev || 0),
      Number(patch.hiddenRev || 0)
    ),
    archiveRev: Math.max(
      Number(existingEntry.archiveRev || 0),
      Number(patch.archiveRev || 0)
    ),
    lastReadAtMs: Math.max(
      Number(existingEntry.lastReadAtMs || 0),
      Number(patch.lastReadAtMs || 0)
    ),
    updatedAtMs: Math.max(Number(existingEntry.updatedAtMs || 0), nowMs)
  };

  const entries = Object.entries(prevMap);
  if (entries.length > MAX_SIGNAL_RECENT_CHANGES) {
    entries.sort(
      (a, b) => Number(b[1]?.updatedAtMs || 0) - Number(a[1]?.updatedAtMs || 0)
    );
  }
  const boundedRecentChanges = Object.fromEntries(
    entries.slice(0, MAX_SIGNAL_RECENT_CHANGES)
  );

  return {
    revision: Number(prev.revision || 0) + 1,
    lastEventAtMs: nowMs,
    lastAuthEventAtMs: Number(prev.lastAuthEventAtMs || 0),
    recentChanges: boundedRecentChanges
  };
}
