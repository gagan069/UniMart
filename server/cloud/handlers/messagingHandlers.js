/**
 * UniMart Cloud Mode — Persistent Firestore Messaging Handlers (Phase C4)
 *
 * Implements full Java/MySQL (M5/M6/M7) parity over `/api/conversations*` using Cloud Firestore:
 *   - GET  /api/conversations/unread-count
 *   - GET  /api/conversations
 *   - POST /api/conversations
 *   - GET  /api/conversations/{id}
 *   - GET  /api/conversations/{id}/messages
 *   - POST /api/conversations/{id}/messages
 *   - POST /api/conversations/{id}/read
 *   - POST /api/conversations/{id}/messages/{messageId}/reactions
 *
 * Key Guarantees:
 *   - Single atomic Firestore transaction allocates `conversationSeq`, creates `messages/{seqKey}`,
 *     creates `idempotency/{keyHash}`, updates `conversations/{convId}`, both participants'
 *     `users/{uid}/conversations/{convId}` inbox projections, and both `chatSignals/inbox` docs.
 *   - Zero permanent sequence gaps on interrupted requests; strict idempotent retry semantics.
 *   - Enforces single reaction per user per message (V007 parity) and emoji-scoped stale-removal protection.
 *   - Server-authoritative participant derivation, listing lifecycle enforcement, and deny-by-default privacy.
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import { enforceDistributedRateLimit, requireVerified, verifyCsrf } from '../authGuard.js';
import { ApiError, applyNoStoreHeaders, readJsonBody, sendJson } from '../httpUtils.js';
import { validateCloudId } from '../listingValidators.js';
import { MAX_MESSAGE_JSON_BODY_BYTES } from '../config.js';
import {
  buildConversationId,
  buildIdempotencyDocId,
  buildMessageDocId,
  buildPreview,
  buildUpdatedSignalData,
  DEFAULT_CONVERSATIONS_PAGE_SIZE,
  DEFAULT_MESSAGES_PAGE_SIZE,
  MAX_CONVERSATIONS_PAGE_SIZE,
  MAX_MESSAGES_PAGE_SIZE,
  rejectParticipantInjection,
  rejectSenderInjection,
  resolveMessagingPermission,
  sha256Hex,
  toConversationDto,
  toMessageDto,
  validateArchiveFlag,
  validateClientMessageId,
  validateConversationId,
  validateDeleteScope,
  validateMessageBody,
  validateMessageId,
  validateMessageType,
  validateOptionalReplyToMessageId,
  validateReactionAction,
  validateReactionEmoji
} from '../messagingValidators.js';

const MAX_INBOX_SCAN = 200;

async function getAllChunked(db, refs = []) {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const results = [];
  for (let i = 0; i < refs.length; i += 100) {
    const chunk = refs.slice(i, i + 100);
    const snaps = await db.getAll(...chunk);
    results.push(...snaps);
  }
  return results;
}

async function resolveReplyPreviewsForPage(db, convId, viewerUid, clearedThroughSeq, pageDocs = []) {
  const replyTargets = new Map();
  for (const doc of pageDocs) {
    if (doc.deletedForEveryone || !doc.replyTo?.messageId) continue;
    const targetId = String(doc.replyTo.messageId);
    if (!replyTargets.has(targetId)) {
      replyTargets.set(targetId, doc.replyTo);
    }
  }
  if (replyTargets.size === 0) return new Map();

  const pageMap = new Map(pageDocs.map((d) => [String(d.id), d]));
  const hiddenRefs = [];
  const msgRefs = [];

  for (const targetId of replyTargets.keys()) {
    hiddenRefs.push(db.doc(`users/${viewerUid}/conversations/${convId}/hiddenMessages/${targetId}`));
    if (!pageMap.has(targetId)) {
      msgRefs.push(db.doc(`conversations/${convId}/messages/${targetId}`));
    }
  }

  const allSnaps = await getAllChunked(db, [...hiddenRefs, ...msgRefs]);
  const hiddenSet = new Set();
  for (let i = 0; i < hiddenRefs.length; i += 1) {
    if (allSnaps[i]?.exists) {
      hiddenSet.add(hiddenRefs[i].id);
    }
  }
  for (let i = hiddenRefs.length; i < allSnaps.length; i += 1) {
    const snap = allSnaps[i];
    if (snap?.exists) {
      pageMap.set(snap.id, { id: snap.id, ...snap.data() });
    }
  }

  const resolved = new Map();
  for (const [targetId, meta] of replyTargets.entries()) {
    const targetDoc = pageMap.get(targetId) || null;
    const targetSeq = Number(targetDoc?.conversationSeq ?? meta.conversationSeq ?? 0);
    const senderId = String(targetDoc?.senderId || meta.senderId || '');
    const senderName = targetDoc?.senderName || meta.senderName || 'Student';

    if (hiddenSet.has(targetId) || targetSeq <= clearedThroughSeq || !targetDoc) {
      resolved.set(targetId, {
        messageId: targetId,
        conversationSeq: targetSeq,
        senderId,
        senderName,
        status: 'unavailable',
        preview: 'Original message unavailable.'
      });
    } else if (targetDoc.deletedForEveryone) {
      resolved.set(targetId, {
        messageId: targetId,
        conversationSeq: targetSeq,
        senderId,
        senderName,
        status: 'deleted',
        preview: 'Original message deleted.'
      });
    } else {
      resolved.set(targetId, {
        messageId: targetId,
        conversationSeq: targetSeq,
        senderId,
        senderName,
        status: 'available',
        preview: buildPreview(targetDoc.body)
      });
    }
  }
  return resolved;
}

function parseBoundedInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER, errorCode = 'INVALID_PARAMETER' } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw ApiError.badRequest(errorCode, 'Invalid numeric parameter.');
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < min) {
    throw ApiError.badRequest(errorCode, `Parameter must be at least ${min}.`);
  }
  return Math.min(num, max);
}

function parseOptionalCursor(raw, { min = 0, name = 'cursor' } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw ApiError.badRequest('INVALID_CURSOR', `${name} must be an integer.`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < min) {
    throw ApiError.badRequest('INVALID_CURSOR', `${name} must be at least ${min}.`);
  }
  return num;
}

export const DEFAULT_UNREAD_SUMMARY_BATCH_SIZE = 200;
export const MAX_UNREAD_SUMMARY_PAGES = 5;

export async function fetchUnreadSummaryForUser(
  db,
  uid,
  { batchSize = DEFAULT_UNREAD_SUMMARY_BATCH_SIZE, maxPages = MAX_UNREAD_SUMMARY_PAGES } = {}
) {
  const safeBatch = Math.max(1, Math.min(500, Number(batchSize) || DEFAULT_UNREAD_SUMMARY_BATCH_SIZE));
  const safeMaxPages = Math.max(1, Math.min(20, Number(maxPages) || MAX_UNREAD_SUMMARY_PAGES));
  const unreadCap = safeBatch * safeMaxPages;
  const col = db.collection(`users/${uid}/conversations`);

  let totalUnreadMessages = 0;
  let unreadConversationsCount = 0;
  let truncated = false;
  let lastDoc = null;

  for (let page = 0; page < safeMaxPages; page += 1) {
    let q = col
      .where('unreadCount', '>', 0)
      .orderBy('unreadCount', 'asc')
      .limit(safeBatch + 1);
    if (lastDoc) {
      q = q.startAfter(lastDoc);
    }

    const snap = await q.get();
    if (snap.empty) {
      break;
    }

    const hasMoreInQuery = snap.docs.length > safeBatch;
    const pageDocs = hasMoreInQuery ? snap.docs.slice(0, safeBatch) : snap.docs;

    for (const docSnap of pageDocs) {
      const count = Math.max(0, Number(docSnap.data()?.unreadCount || 0));
      if (count > 0) {
        totalUnreadMessages += count;
        unreadConversationsCount += 1;
      }
    }

    if (!hasMoreInQuery) {
      break;
    }

    if (page === safeMaxPages - 1) {
      truncated = true;
      break;
    }

    lastDoc = pageDocs[pageDocs.length - 1];
  }

  return {
    totalUnreadMessages,
    unreadTotal: totalUnreadMessages,
    unreadConversationsCount,
    unreadSummaryTruncated: truncated,
    unreadSummaryCap: unreadCap
  };
}

/**
 * Core transactional message sender extracted cleanly so automated tests can inject
 * simulated pre-commit / post-commit faults without exposing any public debug endpoint.
 */
export async function sendCloudMessage({
  db,
  actorUid,
  actorName,
  conversationId,
  body,
  clientMessageId,
  type = 'text',
  replyToMessageId = null,
  onBeforeCommit = null
}) {
  const convId = validateConversationId(conversationId);
  validateMessageType(type);
  const cleanClientMessageId = validateClientMessageId(clientMessageId);
  const validatedBody = validateMessageBody(body);
  const cleanReplyToId = validateOptionalReplyToMessageId(replyToMessageId);
  const bodyHash = sha256Hex(
    cleanReplyToId ? `${validatedBody}\n__reply:${cleanReplyToId}` : validatedBody
  );
  const idemId = buildIdempotencyDocId(actorUid, cleanClientMessageId);

  const convRef = db.doc(`conversations/${convId}`);
  const idemRef = db.doc(`conversations/${convId}/idempotency/${idemId}`);

  const txResult = await db.runTransaction(async (tx) => {
    const convSnap = await tx.get(convRef);
    if (!convSnap.exists) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const conv = { id: convSnap.id, ...convSnap.data() };
    const isBuyer = String(conv.buyerId) === String(actorUid);
    const isSeller = String(conv.sellerId) === String(actorUid);
    if (!isBuyer && !isSeller) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
    const listingRef = db.doc(`listings/${conv.listingId}`);
    const otherUserRef = db.doc(`users/${otherUid}`);
    const buyerSignalRef = db.doc(`users/${conv.buyerId}/chatSignals/inbox`);
    const sellerSignalRef = db.doc(`users/${conv.sellerId}/chatSignals/inbox`);
    const buyerInboxRef = db.doc(`users/${conv.buyerId}/conversations/${convId}`);
    const sellerInboxRef = db.doc(`users/${conv.sellerId}/conversations/${convId}`);

    const readRefs = [
      idemRef,
      listingRef,
      otherUserRef,
      buyerSignalRef,
      sellerSignalRef,
      buyerInboxRef,
      sellerInboxRef
    ];
    let replyMsgRef = null;
    let actorReplyHiddenRef = null;
    if (cleanReplyToId) {
      replyMsgRef = db.doc(`conversations/${convId}/messages/${cleanReplyToId}`);
      actorReplyHiddenRef = db.doc(
        `users/${actorUid}/conversations/${convId}/hiddenMessages/${cleanReplyToId}`
      );
      readRefs.push(replyMsgRef, actorReplyHiddenRef);
    }

    // Execute ALL remaining reads strictly before ANY writes
    const readSnaps = await tx.getAll(...readRefs);
    const [
      idemSnap,
      listingSnap,
      otherUserSnap,
      buyerSignalSnap,
      sellerSignalSnap,
      buyerInboxSnap,
      sellerInboxSnap
    ] = readSnaps;
    const replyMsgSnap = cleanReplyToId ? readSnaps[7] : null;
    const actorReplyHiddenSnap = cleanReplyToId ? readSnaps[8] : null;

    const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
    const otherUserDoc = otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null;
    const actorInboxDoc = (isBuyer ? buyerInboxSnap : sellerInboxSnap)?.exists
      ? (isBuyer ? buyerInboxSnap : sellerInboxSnap).data()
      : null;
    const actorClearedThroughSeq = Math.max(0, Number(actorInboxDoc?.clearedThroughSeq || 0));

    if (idemSnap.exists) {
      const existingIdem = idemSnap.data();
      if (existingIdem.bodyHash !== bodyHash) {
        throw ApiError.conflict(
          'IDEMPOTENCY_CONFLICT',
          'clientMessageId was already used with a different message body.'
        );
      }
      const existingMsgRef = db.doc(`conversations/${convId}/messages/${existingIdem.messageId}`);
      const existingMsgSnap = await tx.get(existingMsgRef);
      if (existingMsgSnap.exists) {
        return {
          idempotentReplay: true,
          msgDoc: { id: existingMsgSnap.id, ...existingMsgSnap.data() },
          convDoc: conv,
          listingDoc,
          otherUserDoc,
          actorInboxDoc,
          replyPreview: null
        };
      }
    }

    const permission = resolveMessagingPermission(listingDoc, otherUserDoc);
    if (!permission.allowed) {
      throw ApiError.conflict(permission.code, permission.reason);
    }

    let replyMeta = null;
    let replyPreview = null;
    if (cleanReplyToId) {
      if (!replyMsgSnap?.exists) {
        throw ApiError.badRequest(
          'INVALID_REPLY_TARGET',
          'The message you are replying to does not exist in this conversation.'
        );
      }
      const targetMsg = { id: replyMsgSnap.id, ...replyMsgSnap.data() };
      if (targetMsg.deletedForEveryone) {
        throw ApiError.conflict(
          'REPLY_TARGET_DELETED',
          'Cannot reply to a message that was deleted for everyone.'
        );
      }
      if (
        Number(targetMsg.conversationSeq || 0) <= actorClearedThroughSeq ||
        actorReplyHiddenSnap?.exists
      ) {
        throw ApiError.badRequest(
          'INVALID_REPLY_TARGET',
          'The referenced message is no longer available in your conversation.'
        );
      }
      replyMeta = {
        messageId: cleanReplyToId,
        conversationSeq: Number(targetMsg.conversationSeq || 0),
        senderId: String(targetMsg.senderId || ''),
        senderName: targetMsg.senderName || 'Student'
      };
      replyPreview = {
        ...replyMeta,
        status: 'available',
        preview: buildPreview(targetMsg.body)
      };
    }

    if (typeof onBeforeCommit === 'function') {
      await onBeforeCommit();
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextSeq = Number(conv.lastMessageSeq || 0) + 1;
    const msgId = buildMessageDocId(nextSeq);
    const preview = buildPreview(validatedBody);

    const nextBuyerReadSeq = isBuyer
      ? Math.max(Number(conv.buyerLastReadSeq || 0), nextSeq)
      : Number(conv.buyerLastReadSeq || 0);
    const nextSellerReadSeq = isSeller
      ? Math.max(Number(conv.sellerLastReadSeq || 0), nextSeq)
      : Number(conv.sellerLastReadSeq || 0);

    const nextBuyerUnread = isBuyer ? 0 : Math.max(0, Number(conv.buyerUnreadCount || 0)) + 1;
    const nextSellerUnread = isSeller ? 0 : Math.max(0, Number(conv.sellerUnreadCount || 0)) + 1;

    const msgDoc = {
      id: msgId,
      conversationId: convId,
      conversationSeq: nextSeq,
      reactionRev: 0,
      mutationRev: 0,
      senderId: String(actorUid),
      senderName: actorName || (isBuyer ? conv.buyerName : conv.sellerName) || 'Campus Member',
      clientMessageId: cleanClientMessageId,
      messageType: 'text',
      body: validatedBody,
      deletedForEveryone: false,
      editedAt: null,
      editedAtMs: 0,
      replyTo: replyMeta,
      reactionsByUser: {},
      createdAt: nowIso,
      createdAtMs: nowMs,
      updatedAt: nowIso,
      updatedAtMs: nowMs
    };

    const prevBuyerSent = Number(conv.buyerSentCount || 0);
    const prevSellerSent = Number(conv.sellerSentCount || 0);
    const nextBuyerSent = isBuyer ? prevBuyerSent + 1 : prevBuyerSent;
    const nextSellerSent = isSeller ? prevSellerSent + 1 : prevSellerSent;
    const isFirstBuyerEnquiry = isBuyer && prevBuyerSent === 0;

    const updatedConv = {
      ...conv,
      lastMessageSeq: nextSeq,
      lastMessageId: msgId,
      lastMessagePreview: preview,
      lastMessageDeleted: false,
      lastMessageSenderId: String(actorUid),
      lastMessageAt: nowIso,
      lastMessageAtMs: nowMs,
      lastActivityAt: nowIso,
      lastActivityMs: nowMs,
      buyerLastReadSeq: nextBuyerReadSeq,
      sellerLastReadSeq: nextSellerReadSeq,
      buyerUnreadCount: nextBuyerUnread,
      sellerUnreadCount: nextSellerUnread,
      buyerSentCount: nextBuyerSent,
      sellerSentCount: nextSellerSent,
      twoWayInteracted: nextBuyerSent > 0 && nextSellerSent > 0,
      updatedAt: nowIso,
      updatedAtMs: nowMs
    };

    const msgRef = db.doc(`conversations/${convId}/messages/${msgId}`);
    const buyerUnarchivePatch = !isBuyer ? { archived: false, archivedAt: null, archivedAtMs: null } : {};
    const sellerUnarchivePatch = !isSeller ? { archived: false, archivedAt: null, archivedAtMs: null } : {};

    tx.set(msgRef, msgDoc);
    tx.set(idemRef, {
      senderId: String(actorUid),
      clientMessageId: cleanClientMessageId,
      bodyHash,
      messageId: msgId,
      conversationSeq: nextSeq,
      createdAt: nowIso,
      createdAtMs: nowMs
    });
    tx.set(convRef, updatedConv, { merge: true });
    if (isFirstBuyerEnquiry && listingSnap.exists) {
      tx.set(
        listingRef,
        {
          enquiryCount: Number(listingDoc?.enquiryCount || 0) + 1
        },
        { merge: true }
      );
    }

    tx.set(
      buyerInboxRef,
      {
        conversationId: convId,
        listingId: String(conv.listingId),
        otherParticipantId: String(conv.sellerId),
        role: 'buyer',
        unreadCount: nextBuyerUnread,
        myLastReadSeq: nextBuyerReadSeq,
        lastMessageSeq: nextSeq,
        lastActivityMs: nowMs,
        updatedAtMs: nowMs,
        ...buyerUnarchivePatch
      },
      { merge: true }
    );

    tx.set(
      sellerInboxRef,
      {
        conversationId: convId,
        listingId: String(conv.listingId),
        otherParticipantId: String(conv.buyerId),
        role: 'seller',
        unreadCount: nextSellerUnread,
        myLastReadSeq: nextSellerReadSeq,
        lastMessageSeq: nextSeq,
        lastActivityMs: nowMs,
        updatedAtMs: nowMs,
        ...sellerUnarchivePatch
      },
      { merge: true }
    );

    tx.set(
      buyerSignalRef,
      buildUpdatedSignalData(
        buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
        convId,
        {
          lastMessageSeq: nextSeq,
          ...(!isBuyer && buyerInboxSnap?.data()?.archived
            ? { archiveRev: Number(buyerSignalSnap.data()?.recentChanges?.[convId]?.archiveRev || 0) + 1 }
            : {})
        },
        nowMs
      )
    );
    tx.set(
      sellerSignalRef,
      buildUpdatedSignalData(
        sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
        convId,
        {
          lastMessageSeq: nextSeq,
          ...(!isSeller && sellerInboxSnap?.data()?.archived
            ? { archiveRev: Number(sellerSignalSnap.data()?.recentChanges?.[convId]?.archiveRev || 0) + 1 }
            : {})
        },
        nowMs
      )
    );

    return {
      idempotentReplay: false,
      msgDoc,
      convDoc: updatedConv,
      listingDoc,
      otherUserDoc,
      actorInboxDoc,
      replyPreview
    };
  }, { maxAttempts: 15 });

  let resolvedReplyPreview = txResult.replyPreview;
  if (txResult.idempotentReplay && txResult.msgDoc?.replyTo?.messageId) {
    const clearedSeq = Math.max(0, Number(txResult.actorInboxDoc?.clearedThroughSeq || 0));
    const map = await resolveReplyPreviewsForPage(db, convId, actorUid, clearedSeq, [txResult.msgDoc]);
    resolvedReplyPreview = map.get(String(txResult.msgDoc.replyTo.messageId)) || null;
  }

  const conversationDto = toConversationDto(
    txResult.convDoc,
    txResult.listingDoc,
    txResult.otherUserDoc,
    actorUid,
    txResult.actorInboxDoc
  );
  const messageDto = toMessageDto(
    txResult.msgDoc,
    actorUid,
    conversationDto.otherParticipantLastReadSeq,
    { replyPreview: resolvedReplyPreview }
  );

  return {
    idempotentReplay: txResult.idempotentReplay,
    message: messageDto,
    conversation: conversationDto
  };
}

export function registerCloudMessagingRoutes(router) {
  // ── 1. Unread Summary Count (Zero rate-limit writes on read) ──────────────
  router.register('GET', '/api/conversations/unread-count', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);
    const summary = await fetchUnreadSummaryForUser(db, session.uid);
    sendJson(res, 200, summary);
  });

  // ── 2. User-Scoped Paginated Inbox (Active / Archived / Bounded Search) ───
  router.register('GET', '/api/conversations', async ({ req, res, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const page = parseBoundedInt(searchParams.get('page'), 1, { min: 1, max: 500 });
    const pageSize = parseBoundedInt(searchParams.get('pageSize'), DEFAULT_CONVERSATIONS_PAGE_SIZE, {
      min: 1,
      max: MAX_CONVERSATIONS_PAGE_SIZE
    });
    const rawScope = String(searchParams.get('scope') || 'active').trim().toLowerCase();
    if (!['active', 'archived', 'all'].includes(rawScope)) {
      throw ApiError.badRequest('INVALID_SCOPE', "Scope must be 'active', 'archived', or 'all'.");
    }
    const rawQuery = String(searchParams.get('q') || '').trim();
    if (rawQuery.length > 100) {
      throw ApiError.badRequest('INVALID_SEARCH_QUERY', 'Search query cannot exceed 100 characters.');
    }
    const qLower = rawQuery.toLowerCase();

    const inboxCol = db.collection(`users/${session.uid}/conversations`);
    const scanSnap = await inboxCol
      .orderBy('lastActivityMs', 'desc')
      .limit(MAX_INBOX_SCAN + 1)
      .get();

    const searchTruncated = scanSnap.docs.length > MAX_INBOX_SCAN;
    const scannedInboxDocs = scanSnap.docs.slice(0, MAX_INBOX_SCAN).map((d) => ({
      id: d.id,
      ...d.data()
    }));

    let archivedCount = 0;
    let archivedUnreadCount = 0;
    for (const d of scannedInboxDocs) {
      if (d.archived) {
        archivedCount += 1;
        archivedUnreadCount += Math.max(0, Number(d.unreadCount || 0));
      }
    }

    const scopedInboxDocs = scannedInboxDocs.filter((d) => {
      if (rawScope === 'archived') return Boolean(d.archived);
      if (rawScope === 'active') return !d.archived;
      return true;
    });

    if (scopedInboxDocs.length === 0) {
      sendJson(res, 200, {
        items: [],
        pagination: { page, pageSize, total: 0, totalPages: 0 },
        archivedCount,
        archivedUnreadCount,
        searchTruncated
      });
      return;
    }

    const offset = (page - 1) * pageSize;
    const targetInboxDocs = qLower
      ? scopedInboxDocs
      : scopedInboxDocs.slice(offset, offset + pageSize);

    if (targetInboxDocs.length === 0) {
      const total = qLower ? 0 : scopedInboxDocs.length;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
      sendJson(res, 200, {
        items: [],
        pagination: { page, pageSize, total, totalPages },
        archivedCount,
        archivedUnreadCount,
        searchTruncated
      });
      return;
    }

    const inboxMap = new Map(targetInboxDocs.map((d) => [String(d.id), d]));
    const preknownListingIds = new Set();
    const preknownOtherUserIds = new Set();
    let allHaveInboxHints = true;
    for (const d of targetInboxDocs) {
      if (d.listingId && d.otherParticipantId) {
        preknownListingIds.add(String(d.listingId));
        preknownOtherUserIds.add(String(d.otherParticipantId));
      } else {
        allHaveInboxHints = false;
      }
    }

    let convSnaps;
    let listingSnaps = [];
    let userSnaps = [];

    if (allHaveInboxHints) {
      [convSnaps, listingSnaps, userSnaps] = await Promise.all([
        getAllChunked(
          db,
          targetInboxDocs.map((d) => db.doc(`conversations/${d.id}`))
        ),
        getAllChunked(
          db,
          [...preknownListingIds].map((id) => db.doc(`listings/${id}`))
        ),
        getAllChunked(
          db,
          [...preknownOtherUserIds].map((id) => db.doc(`users/${id}`))
        )
      ]);
    } else {
      convSnaps = await getAllChunked(
        db,
        targetInboxDocs.map((d) => db.doc(`conversations/${d.id}`))
      );
    }

    const convDocs = convSnaps.filter((s) => s.exists).map((s) => ({ id: s.id, ...s.data() }));

    if (convDocs.length === 0) {
      sendJson(res, 200, {
        items: [],
        pagination: { page, pageSize, total: 0, totalPages: 0 },
        archivedCount,
        archivedUnreadCount,
        searchTruncated
      });
      return;
    }

    if (!allHaveInboxHints) {
      const listingIds = [...new Set(convDocs.map((c) => String(c.listingId)))];
      const otherUserIds = [
        ...new Set(
          convDocs.map((c) =>
            String(c.buyerId) === String(session.uid) ? String(c.sellerId) : String(c.buyerId)
          )
        )
      ];

      [listingSnaps, userSnaps] = await Promise.all([
        getAllChunked(
          db,
          listingIds.map((id) => db.doc(`listings/${id}`))
        ),
        getAllChunked(
          db,
          otherUserIds.map((id) => db.doc(`users/${id}`))
        )
      ]);
    }

    const listingMap = new Map();
    for (const s of listingSnaps) {
      if (s.exists) listingMap.set(s.id, { id: s.id, ...s.data() });
    }
    const userMap = new Map();
    for (const s of userSnaps) {
      if (s.exists) userMap.set(s.id, { id: s.id, ...s.data() });
    }

    let mappedItems = convDocs.map((convDoc) => {
      const otherUid =
        String(convDoc.buyerId) === String(session.uid)
          ? String(convDoc.sellerId)
          : String(convDoc.buyerId);
      return toConversationDto(
        convDoc,
        listingMap.get(String(convDoc.listingId)) || null,
        userMap.get(otherUid) || null,
        session.uid,
        inboxMap.get(String(convDoc.id)) || null
      );
    });

    if (qLower) {
      mappedItems = mappedItems.filter((item) => {
        const pName = String(item.participant?.displayName || item.participant?.name || '').toLowerCase();
        const lTitle = String(item.listing?.title || '').toLowerCase();
        return pName.includes(qLower) || lTitle.includes(qLower);
      });
    }

    const total = qLower ? mappedItems.length : scopedInboxDocs.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
    const pageItems = qLower ? mappedItems.slice(offset, offset + pageSize) : mappedItems;

    sendJson(res, 200, {
      items: pageItems,
      pagination: { page, pageSize, total, totalPages },
      archivedCount,
      archivedUnreadCount,
      searchTruncated
    });
  });

  // ── 3. Start or Retrieve Listing-Specific Conversation ────────────────────
  router.register('POST', '/api/conversations', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:msg:conv:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many conversation requests. Please wait a moment.'
    });

    const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES);
    rejectParticipantInjection(body);

    const isDualModeAdmin =
      session.userDoc.role === 'admin' && session.userDoc.canUseStudentMode === true;
    if (session.userDoc.role === 'admin' && !isDualModeAdmin) {
      throw ApiError.forbidden(
        'ADMIN_CONVERSATION_FORBIDDEN',
        'Administrator accounts cannot initiate buyer-seller marketplace conversations.'
      );
    }

    const listingId = validateCloudId(body?.listingId ?? body?.listing_id, 'INVALID_LISTING_ID', 'Listing ID');

    const result = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const listingSnap = await tx.get(listingRef);
      if (!listingSnap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }

      const listingDoc = { id: listingSnap.id, ...listingSnap.data() };
      const sellerUid = String(listingDoc.sellerId || '');
      if (sellerUid === String(session.uid)) {
        throw ApiError.badRequest(
          'SELF_CHAT_FORBIDDEN',
          'You cannot start a conversation on your own listing.'
        );
      }

      const convId = buildConversationId(listingId, session.uid, sellerUid);
      const convRef = db.doc(`conversations/${convId}`);
      const sellerRef = db.doc(`users/${sellerUid}`);
      const buyerSignalRef = db.doc(`users/${session.uid}/chatSignals/inbox`);
      const sellerSignalRef = db.doc(`users/${sellerUid}/chatSignals/inbox`);

      const [convSnap, sellerSnap, buyerSignalSnap, sellerSignalSnap] = await tx.getAll(
        convRef,
        sellerRef,
        buyerSignalRef,
        sellerSignalRef
      );
      const sellerDoc = sellerSnap.exists ? { id: sellerSnap.id, ...sellerSnap.data() } : null;

      // Return existing thread unconditionally for its verified participant (sold/removed continuity)
      if (convSnap.exists) {
        return {
          created: false,
          convDoc: { id: convSnap.id, ...convSnap.data() },
          listingDoc,
          sellerDoc
        };
      }

      if (listingDoc.isDeleted || listingDoc.status === 'pending' || listingDoc.status === 'rejected') {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      if (listingDoc.status === 'sold') {
        throw ApiError.conflict(
          'LISTING_SOLD',
          'This item has already been marked as sold and is closed to new inquiries.'
        );
      }
      if (listingDoc.status !== 'approved') {
        throw ApiError.conflict(
          'LISTING_UNAVAILABLE',
          'This listing is not currently available for buyer inquiries.'
        );
      }
      if (!sellerDoc || sellerDoc.accountStatus !== 'active' || sellerDoc.emailVerified !== true) {
        throw ApiError.conflict(
          'SELLER_UNAVAILABLE',
          'The seller account is currently unavailable.'
        );
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const convDoc = {
        id: convId,
        listingId: String(listingId),
        buyerId: String(session.uid),
        sellerId: sellerUid,
        participantIds: [String(session.uid), sellerUid],
        buyerName: session.userDoc.name || 'Student',
        buyerDepartment: session.userDoc.department || null,
        sellerName: sellerDoc.name || listingDoc.sellerName || 'Student',
        sellerDepartment: sellerDoc.department || listingDoc.sellerDepartment || null,
        lastMessageSeq: 0,
        lastReactionRev: 0,
        lastMessageId: null,
        lastMessagePreview: null,
        lastMessageSenderId: null,
        lastMessageAt: null,
        lastMessageAtMs: 0,
        buyerLastReadSeq: 0,
        sellerLastReadSeq: 0,
        buyerUnreadCount: 0,
        sellerUnreadCount: 0,
        createdAt: nowIso,
        createdAtMs: nowMs,
        updatedAt: nowIso,
        updatedAtMs: nowMs,
        lastActivityAt: nowIso,
        lastActivityMs: nowMs
      };

      const buyerInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);
      const sellerInboxRef = db.doc(`users/${sellerUid}/conversations/${convId}`);

      tx.set(convRef, convDoc);
      tx.set(buyerInboxRef, {
        conversationId: convId,
        listingId: String(listingId),
        otherParticipantId: sellerUid,
        role: 'buyer',
        unreadCount: 0,
        myLastReadSeq: 0,
        lastMessageSeq: 0,
        lastActivityMs: nowMs,
        updatedAtMs: nowMs
      });
      tx.set(sellerInboxRef, {
        conversationId: convId,
        listingId: String(listingId),
        otherParticipantId: String(session.uid),
        role: 'seller',
        unreadCount: 0,
        myLastReadSeq: 0,
        lastMessageSeq: 0,
        lastActivityMs: nowMs,
        updatedAtMs: nowMs
      });
      tx.set(
        buyerSignalRef,
        buildUpdatedSignalData(
          buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
          convId,
          { lastMessageSeq: 0 },
          nowMs
        )
      );
      tx.set(
        sellerSignalRef,
        buildUpdatedSignalData(
          sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
          convId,
          { lastMessageSeq: 0 },
          nowMs
        )
      );

      return {
        created: true,
        convDoc,
        listingDoc,
        sellerDoc
      };
    });

    sendJson(res, result.created ? 201 : 200, {
      conversation: toConversationDto(
        result.convDoc,
        result.listingDoc,
        result.sellerDoc,
        session.uid
      ),
      created: result.created
    });
  });

  // ── 4. Single Conversation Detail ─────────────────────────────────────────
  router.register('GET', '/api/conversations/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);
    const convId = validateConversationId(params.id);

    const convSnap = await db.doc(`conversations/${convId}`).get();
    if (!convSnap.exists) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const convDoc = { id: convSnap.id, ...convSnap.data() };
    const isBuyer = String(convDoc.buyerId) === String(session.uid);
    const isSeller = String(convDoc.sellerId) === String(session.uid);
    if (!isBuyer && !isSeller) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const otherUid = isBuyer ? String(convDoc.sellerId) : String(convDoc.buyerId);
    const [listingSnap, otherUserSnap, userInboxSnap] = await db.getAll(
      db.doc(`listings/${convDoc.listingId}`),
      db.doc(`users/${otherUid}`),
      db.doc(`users/${session.uid}/conversations/${convId}`)
    );

    sendJson(res, 200, {
      conversation: toConversationDto(
        convDoc,
        listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
        otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
        session.uid,
        userInboxSnap.exists ? userInboxSnap.data() : null
      )
    });
  });

  // ── 5. Paginated, Incremental, Reaction-Delta & Mutation-Delta History ────
  router.register('GET', '/api/conversations/{id}/messages', async ({ req, res, params, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);
    const convId = validateConversationId(params.id);

    const limit = parseBoundedInt(searchParams.get('limit'), DEFAULT_MESSAGES_PAGE_SIZE, {
      min: 1,
      max: MAX_MESSAGES_PAGE_SIZE
    });
    const beforeSeq = parseOptionalCursor(searchParams.get('beforeSeq'), { min: 1, name: 'beforeSeq' });
    const afterSeq = parseOptionalCursor(searchParams.get('afterSeq'), { min: 0, name: 'afterSeq' });
    const updatedAfterMs = parseOptionalCursor(searchParams.get('updatedAfterMs'), {
      min: 0,
      name: 'updatedAfterMs'
    });
    const afterReactionRev = parseOptionalCursor(searchParams.get('afterReactionRev'), {
      min: 0,
      name: 'afterReactionRev'
    });
    const afterMutationRev = parseOptionalCursor(searchParams.get('afterMutationRev'), {
      min: 0,
      name: 'afterMutationRev'
    });

    const cursorModes = [
      beforeSeq !== null,
      afterSeq !== null,
      updatedAfterMs !== null,
      afterReactionRev !== null,
      afterMutationRev !== null
    ].filter(Boolean).length;
    if (cursorModes > 1) {
      throw ApiError.badRequest(
        'INVALID_CURSOR',
        'Specify at most one cursor parameter among beforeSeq, afterSeq, updatedAfterMs, afterReactionRev, or afterMutationRev.'
      );
    }

    const [convSnap, userInboxSnap] = await db.getAll(
      db.doc(`conversations/${convId}`),
      db.doc(`users/${session.uid}/conversations/${convId}`)
    );
    if (!convSnap.exists) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }
    const convDoc = convSnap.data();
    const isBuyer = String(convDoc.buyerId) === String(session.uid);
    const isSeller = String(convDoc.sellerId) === String(session.uid);
    if (!isBuyer && !isSeller) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const userInboxDoc = userInboxSnap.exists ? userInboxSnap.data() : null;
    const clearedThroughSeq = Math.max(0, Number(userInboxDoc?.clearedThroughSeq || 0));
    const myLastReadSeq = isBuyer
      ? Number(convDoc.buyerLastReadSeq || 0)
      : Number(convDoc.sellerLastReadSeq || 0);
    const otherParticipantLastReadSeq = isBuyer
      ? Number(convDoc.sellerLastReadSeq || 0)
      : Number(convDoc.buyerLastReadSeq || 0);
    const latestSeq = Number(convDoc.lastMessageSeq || 0);
    const latestReactionRev = Number(convDoc.lastReactionRev || 0);
    const latestMutationRev = Number(convDoc.lastMutationRev ?? latestReactionRev);

    const messagesCol = db.collection(`conversations/${convId}/messages`);
    const hiddenCol = db.collection(`users/${session.uid}/conversations/${convId}/hiddenMessages`);
    let visibleDocs = [];
    let rawSlice = [];
    let hasMore = false;
    let hiddenMessageIds = [];

    if (afterMutationRev !== null) {
      const [mutSnap, hiddenSnap] = await Promise.all([
        messagesCol
          .where('mutationRev', '>', afterMutationRev)
          .orderBy('mutationRev', 'asc')
          .limit(limit + 1)
          .get(),
        hiddenCol.where('conversationSeq', '>', clearedThroughSeq).limit(500).get()
      ]);
      hasMore = mutSnap.docs.length > limit;
      rawSlice = mutSnap.docs.slice(0, limit).map((d) => ({ id: d.id, ...d.data() }));
      const hiddenSet = new Set(hiddenSnap.docs.map((d) => d.id));
      hiddenMessageIds = [...hiddenSet];
      visibleDocs = rawSlice
        .filter((d) => Number(d.conversationSeq || 0) > clearedThroughSeq && !hiddenSet.has(d.id))
        .sort((a, b) => Number(a.conversationSeq || 0) - Number(b.conversationSeq || 0));
    } else if (afterReactionRev !== null) {
      const snap = await messagesCol
        .where('reactionRev', '>', afterReactionRev)
        .orderBy('reactionRev', 'asc')
        .limit(limit + 1)
        .get();
      hasMore = snap.docs.length > limit;
      rawSlice = snap.docs.slice(0, limit).map((d) => ({ id: d.id, ...d.data() }));
      const hiddenSnaps = await getAllChunked(
        db,
        rawSlice.map((d) => hiddenCol.doc(String(d.id)))
      );
      const hiddenSet = new Set(hiddenSnaps.filter((s) => s.exists).map((s) => s.id));
      visibleDocs = rawSlice
        .filter((d) => Number(d.conversationSeq || 0) > clearedThroughSeq && !hiddenSet.has(d.id))
        .sort((a, b) => Number(a.conversationSeq || 0) - Number(b.conversationSeq || 0));
    } else if (updatedAfterMs !== null) {
      const snap = await messagesCol
        .where('updatedAtMs', '>', updatedAfterMs)
        .orderBy('updatedAtMs', 'asc')
        .limit(limit + 1)
        .get();
      hasMore = snap.docs.length > limit;
      rawSlice = snap.docs.slice(0, limit).map((d) => ({ id: d.id, ...d.data() }));
      const hiddenSnaps = await getAllChunked(
        db,
        rawSlice.map((d) => hiddenCol.doc(String(d.id)))
      );
      const hiddenSet = new Set(hiddenSnaps.filter((s) => s.exists).map((s) => s.id));
      visibleDocs = rawSlice
        .filter((d) => Number(d.conversationSeq || 0) > clearedThroughSeq && !hiddenSet.has(d.id))
        .sort((a, b) => Number(a.conversationSeq || 0) - Number(b.conversationSeq || 0));
    } else if (afterSeq !== null) {
      let cursor = Math.max(afterSeq, clearedThroughSeq);
      const collected = [];
      let more = false;
      for (let attempt = 0; attempt < 3 && collected.length < limit; attempt += 1) {
        const snap = await messagesCol
          .where('conversationSeq', '>', cursor)
          .orderBy('conversationSeq', 'asc')
          .limit(limit + 1)
          .get();
        if (snap.empty) {
          more = false;
          break;
        }
        const batchMore = snap.docs.length > limit;
        const batch = snap.docs.slice(0, limit).map((d) => ({ id: d.id, ...d.data() }));
        const hiddenSnaps = await getAllChunked(
          db,
          batch.map((d) => hiddenCol.doc(String(d.id)))
        );
        const hiddenSet = new Set(hiddenSnaps.filter((s) => s.exists).map((s) => s.id));
        for (const msg of batch) {
          if (Number(msg.conversationSeq || 0) > clearedThroughSeq && !hiddenSet.has(msg.id)) {
            if (collected.length < limit) {
              collected.push(msg);
            } else {
              more = true;
            }
          }
        }
        if (collected.length >= limit) {
          more = more || batchMore;
          break;
        }
        if (!batchMore) {
          more = false;
          break;
        }
        more = true;
        cursor = Number(batch[batch.length - 1].conversationSeq || cursor);
      }
      visibleDocs = collected;
      hasMore = more;
    } else {
      // Initial or beforeSeq descending window
      let upperSeq = beforeSeq;
      const collectedDesc = [];
      let more = false;
      for (let attempt = 0; attempt < 3 && collectedDesc.length < limit; attempt += 1) {
        let q = messagesCol.where('conversationSeq', '>', clearedThroughSeq);
        if (upperSeq !== null) {
          q = q.where('conversationSeq', '<', upperSeq);
        }
        const snap = await q.orderBy('conversationSeq', 'desc').limit(limit + 1).get();
        if (snap.empty) {
          more = false;
          break;
        }
        const batchMore = snap.docs.length > limit;
        const batch = snap.docs.slice(0, limit).map((d) => ({ id: d.id, ...d.data() }));
        const hiddenSnaps = await getAllChunked(
          db,
          batch.map((d) => hiddenCol.doc(String(d.id)))
        );
        const hiddenSet = new Set(hiddenSnaps.filter((s) => s.exists).map((s) => s.id));
        for (const msg of batch) {
          if (!hiddenSet.has(msg.id)) {
            if (collectedDesc.length < limit) {
              collectedDesc.push(msg);
            } else {
              more = true;
            }
          }
        }
        if (collectedDesc.length >= limit) {
          more = more || batchMore;
          break;
        }
        if (!batchMore) {
          more = false;
          break;
        }
        more = true;
        upperSeq = Number(batch[batch.length - 1].conversationSeq || 0);
        if (upperSeq <= clearedThroughSeq + 1) {
          more = false;
          break;
        }
      }
      visibleDocs = [...collectedDesc].reverse();
      hasMore = more;
    }

    const replyPreviewMap = await resolveReplyPreviewsForPage(
      db,
      convId,
      session.uid,
      clearedThroughSeq,
      visibleDocs
    );

    const items = visibleDocs.map((m) =>
      toMessageDto(m, session.uid, otherParticipantLastReadSeq, {
        replyPreview: m.replyTo?.messageId
          ? replyPreviewMap.get(String(m.replyTo.messageId)) || null
          : null
      })
    );

    let nextCursor = null;
    if (afterMutationRev !== null) {
      nextCursor =
        rawSlice.length > 0
          ? rawSlice.reduce((max, d) => Math.max(max, Number(d.mutationRev || 0)), afterMutationRev)
          : latestMutationRev;
    } else if (afterReactionRev !== null && rawSlice.length > 0) {
      nextCursor = rawSlice.reduce(
        (max, d) => Math.max(max, Number(d.reactionRev || 0)),
        afterReactionRev
      );
    } else if (updatedAfterMs !== null && rawSlice.length > 0) {
      nextCursor = rawSlice.reduce(
        (max, d) => Math.max(max, Number(d.updatedAtMs || 0)),
        updatedAfterMs
      );
    } else if (items.length > 0) {
      nextCursor = afterSeq !== null
        ? items[items.length - 1].conversationSeq
        : items[0].conversationSeq;
    }

    sendJson(res, 200, {
      conversationId: convId,
      items,
      hasMore,
      nextCursor,
      latestSeq,
      latestReactionRev,
      latestMutationRev,
      clearedThroughSeq,
      myLastReadSeq,
      otherParticipantLastReadSeq,
      ...(afterMutationRev !== null ? { maxMutationRev: nextCursor, hiddenMessageIds } : {}),
      ...(afterReactionRev !== null && rawSlice.length > 0 ? { maxReactionRev: nextCursor } : {}),
      ...(updatedAfterMs !== null && rawSlice.length > 0 ? { maxUpdatedAtMs: nextCursor } : {})
    });
  });

  // ── 6. Atomic Idempotent Message Submission (with Optional Reply) ─────────
  router.register('POST', '/api/conversations/{id}/messages', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:msg:send:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'You are sending messages too quickly. Please pause briefly.'
    });

    const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES);
    rejectSenderInjection(body);

    const outcome = await sendCloudMessage({
      db,
      actorUid: session.uid,
      actorName: session.userDoc.name,
      conversationId: params.id,
      body: body?.body,
      clientMessageId: body?.clientMessageId,
      type: body?.type,
      replyToMessageId: body?.replyToMessageId ?? body?.reply_to_message_id ?? null
    });

    sendJson(res, outcome.idempotentReplay ? 200 : 201, {
      message: outcome.message,
      conversation: outcome.conversation,
      idempotentReplay: outcome.idempotentReplay
    });
  });

  // ── 7. Monotonic Read Receipt Acknowledgement ─────────────────────────────
  router.register('POST', '/api/conversations/{id}/read', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);
    const convId = validateConversationId(params.id);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:msg:read:${session.uid}`,
      maxAttempts: 120,
      windowSeconds: 60,
      message: 'Too many read updates.'
    });

    const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES, { allowEmpty: true });
    const requestedSeq = parseOptionalCursor(body?.lastReadSeq, { min: 0, name: 'lastReadSeq' });

    const convRef = db.doc(`conversations/${convId}`);
    const txResult = await db.runTransaction(async (tx) => {
      const convSnap = await tx.get(convRef);
      if (!convSnap.exists) {
        throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }

      const conv = { id: convSnap.id, ...convSnap.data() };
      const isBuyer = String(conv.buyerId) === String(session.uid);
      const isSeller = String(conv.sellerId) === String(session.uid);
      if (!isBuyer && !isSeller) {
        throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }

      const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
      const latestSeq = Number(conv.lastMessageSeq || 0);
      const currentReadSeq = isBuyer
        ? Number(conv.buyerLastReadSeq || 0)
        : Number(conv.sellerLastReadSeq || 0);
      const currentUnread = isBuyer
        ? Math.max(0, Number(conv.buyerUnreadCount || 0))
        : Math.max(0, Number(conv.sellerUnreadCount || 0));

      const clampedTarget =
        requestedSeq !== null ? Math.min(requestedSeq, latestSeq) : latestSeq;
      const nextReadSeq = Math.max(currentReadSeq, clampedTarget);

      // Read remaining metadata strictly BEFORE any writes
      const listingRef = db.doc(`listings/${conv.listingId}`);
      const otherUserRef = db.doc(`users/${otherUid}`);
      const otherSignalRef = db.doc(`users/${otherUid}/chatSignals/inbox`);
      const userInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);

      let remainingUnread = currentUnread;
      let tailSnap = null;
      const reads = [listingRef, otherUserRef, otherSignalRef, userInboxRef];

      if (nextReadSeq >= latestSeq) {
        remainingUnread = 0;
      } else if (nextReadSeq > currentReadSeq) {
        const tailQuery = db
          .collection(`conversations/${convId}/messages`)
          .where('conversationSeq', '>', nextReadSeq)
          .orderBy('conversationSeq', 'asc');
        const hiddenQuery = db
          .collection(`users/${session.uid}/conversations/${convId}/hiddenMessages`)
          .where('conversationSeq', '>', nextReadSeq);
        const [metaSnaps, qSnap, hSnap] = await Promise.all([
          tx.getAll(...reads),
          tx.get(tailQuery),
          tx.get(hiddenQuery)
        ]);
        tailSnap = qSnap;
        const [listingSnap, otherUserSnap, otherSignalSnap, userInboxSnap] = metaSnaps;
        const hiddenSet = new Set(hSnap.docs.map((d) => d.id));
        const clearedSeq = Math.max(0, Number(userInboxSnap?.data()?.clearedThroughSeq || 0));

        let count = 0;
        for (const mSnap of tailSnap.docs) {
          const m = mSnap.data();
          if (
            String(m?.senderId || '') !== String(session.uid) &&
            !m?.deletedForEveryone &&
            Number(m?.conversationSeq || 0) > clearedSeq &&
            !hiddenSet.has(mSnap.id)
          ) {
            count += 1;
          }
        }
        remainingUnread = count;

        if (nextReadSeq > currentReadSeq || currentUnread !== remainingUnread) {
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const updatedConv = {
            ...conv,
            ...(isBuyer
              ? { buyerLastReadSeq: nextReadSeq, buyerUnreadCount: remainingUnread }
              : { sellerLastReadSeq: nextReadSeq, sellerUnreadCount: remainingUnread }),
            updatedAt: nowIso,
            updatedAtMs: nowMs
          };
          tx.set(convRef, updatedConv, { merge: true });
          tx.set(
            userInboxRef,
            {
              unreadCount: remainingUnread,
              myLastReadSeq: nextReadSeq,
              updatedAtMs: nowMs
            },
            { merge: true }
          );
          tx.set(
            otherSignalRef,
            buildUpdatedSignalData(
              otherSignalSnap.exists ? otherSignalSnap.data() : null,
              convId,
              { lastReadAtMs: nowMs },
              nowMs
            )
          );
          return {
            convDoc: updatedConv,
            listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
            otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
            userInboxDoc: userInboxSnap.exists ? userInboxSnap.data() : null,
            myLastReadSeq: nextReadSeq,
            unreadCount: remainingUnread
          };
        }

        return {
          convDoc: conv,
          listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
          otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
          userInboxDoc: userInboxSnap.exists ? userInboxSnap.data() : null,
          myLastReadSeq: nextReadSeq,
          unreadCount: remainingUnread
        };
      }

      const [listingSnap, otherUserSnap, otherSignalSnap, userInboxSnap] = await tx.getAll(...reads);

      if (nextReadSeq > currentReadSeq || currentUnread !== remainingUnread) {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const updatedConv = {
          ...conv,
          ...(isBuyer
            ? { buyerLastReadSeq: nextReadSeq, buyerUnreadCount: remainingUnread }
            : { sellerLastReadSeq: nextReadSeq, sellerUnreadCount: remainingUnread }),
          updatedAt: nowIso,
          updatedAtMs: nowMs
        };
        tx.set(convRef, updatedConv, { merge: true });
        tx.set(
          userInboxRef,
          {
            unreadCount: remainingUnread,
            myLastReadSeq: nextReadSeq,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
        tx.set(
          otherSignalRef,
          buildUpdatedSignalData(
            otherSignalSnap.exists ? otherSignalSnap.data() : null,
            convId,
            { lastReadAtMs: nowMs },
            nowMs
          )
        );
        return {
          convDoc: updatedConv,
          listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
          otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
          userInboxDoc: userInboxSnap.exists ? userInboxSnap.data() : null,
          myLastReadSeq: nextReadSeq,
          unreadCount: remainingUnread
        };
      }

      return {
        convDoc: conv,
        listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
        otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
        userInboxDoc: userInboxSnap.exists ? userInboxSnap.data() : null,
        myLastReadSeq: nextReadSeq,
        unreadCount: remainingUnread
      };
    });

    const summary = await fetchUnreadSummaryForUser(db, session.uid);

    sendJson(res, 200, {
      conversation: toConversationDto(
        txResult.convDoc,
        txResult.listingDoc,
        txResult.otherUserDoc,
        session.uid,
        txResult.userInboxDoc
      ),
      myLastReadSeq: txResult.myLastReadSeq,
      unreadCount: txResult.unreadCount,
      totalUnreadMessages: summary.totalUnreadMessages,
      unreadConversationsCount: summary.unreadConversationsCount,
      unreadSummaryTruncated: summary.unreadSummaryTruncated,
      unreadSummaryCap: summary.unreadSummaryCap
    });
  });

  // ── 8. Single Reaction Per User Per Message (V007 Transactional Parity) ───
  router.register(
    'POST',
    '/api/conversations/{id}/messages/{messageId}/reactions',
    async ({ req, res, params }) => {
      applyNoStoreHeaders(res);
      const { db, config } = getCloudAdmin();
      verifyCsrf(req, config, { requireJsonContentType: true });
      const session = await requireVerified(req, res);

      const convId = validateConversationId(params.id);
      const messageId = validateMessageId(params.messageId);

      await enforceDistributedRateLimit({
        db,
        key: `cloud:msg:react:${session.uid}`,
        maxAttempts: 60,
        windowSeconds: 60,
        message: 'Too many reaction updates. Please slow down slightly.'
      });

      const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES);
      const emoji = validateReactionEmoji(body?.emoji);
      const action = validateReactionAction(body?.action);

      const convRef = db.doc(`conversations/${convId}`);
      const msgRef = db.doc(`conversations/${convId}/messages/${messageId}`);

      const txResult = await db.runTransaction(async (tx) => {
        const [convSnap, msgSnap] = await tx.getAll(convRef, msgRef);
        if (!convSnap.exists) {
          throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
        }

        const conv = convSnap.data();
        const isBuyer = String(conv.buyerId) === String(session.uid);
        const isSeller = String(conv.sellerId) === String(session.uid);
        if (!isBuyer && !isSeller) {
          throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
        }

        if (!msgSnap.exists) {
          throw ApiError.notFound('MESSAGE_NOT_FOUND', 'Message not found.');
        }

        const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
        const listingRef = db.doc(`listings/${conv.listingId}`);
        const otherUserRef = db.doc(`users/${otherUid}`);
        const buyerSignalRef = db.doc(`users/${conv.buyerId}/chatSignals/inbox`);
        const sellerSignalRef = db.doc(`users/${conv.sellerId}/chatSignals/inbox`);
        const actorInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);
        const actorHiddenRef = db.doc(
          `users/${session.uid}/conversations/${convId}/hiddenMessages/${messageId}`
        );

        const [
          listingSnap,
          otherUserSnap,
          buyerSignalSnap,
          sellerSignalSnap,
          actorInboxSnap,
          actorHiddenSnap
        ] = await tx.getAll(
          listingRef,
          otherUserRef,
          buyerSignalRef,
          sellerSignalRef,
          actorInboxRef,
          actorHiddenRef
        );

        const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
        const otherUserDoc = otherUserSnap.exists
          ? { id: otherUserSnap.id, ...otherUserSnap.data() }
          : null;

        const msg = { id: msgSnap.id, ...msgSnap.data() };
        const clearedSeq = Math.max(0, Number(actorInboxSnap?.data()?.clearedThroughSeq || 0));
        if (Number(msg.conversationSeq || 0) <= clearedSeq || actorHiddenSnap.exists) {
          throw ApiError.notFound('MESSAGE_NOT_FOUND', 'Message not found.');
        }
        if (msg.deletedForEveryone) {
          throw ApiError.conflict('MESSAGE_DELETED', 'Cannot react to a deleted message.');
        }

        const permission = resolveMessagingPermission(listingDoc, otherUserDoc);
        if (!permission.allowed) {
          throw ApiError.conflict(permission.code, permission.reason);
        }

        const reactionsByUser =
          msg.reactionsByUser && typeof msg.reactionsByUser === 'object'
            ? { ...msg.reactionsByUser }
            : {};

        const uidKey = String(session.uid);
        const existingEmoji = reactionsByUser[uidKey]?.emoji || null;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        let nextEmoji = existingEmoji;
        let mutated = false;

        if (action === 'set') {
          if (existingEmoji !== emoji) {
            reactionsByUser[uidKey] = { emoji, updatedAt: nowIso, updatedAtMs: nowMs };
            nextEmoji = emoji;
            mutated = true;
          }
        } else if (action === 'remove') {
          // Emoji-scoped remove: a delayed removal of an older emoji NEVER clears a newer choice!
          if (existingEmoji === emoji) {
            delete reactionsByUser[uidKey];
            nextEmoji = null;
            mutated = true;
          }
        } else {
          // 'toggle'
          if (existingEmoji === emoji) {
            delete reactionsByUser[uidKey];
            nextEmoji = null;
            mutated = true;
          } else {
            reactionsByUser[uidKey] = { emoji, updatedAt: nowIso, updatedAtMs: nowMs };
            nextEmoji = emoji;
            mutated = true;
          }
        }

        const otherParticipantLastReadSeq = isBuyer
          ? Number(conv.sellerLastReadSeq || 0)
          : Number(conv.buyerLastReadSeq || 0);

        if (!mutated) {
          return {
            msgDoc: msg,
            otherParticipantLastReadSeq,
            nextEmoji,
            latestReactionRev: Number(conv.lastReactionRev || 0),
            latestMutationRev: Number(conv.lastMutationRev ?? conv.lastReactionRev ?? 0)
          };
        }

        const nextReactionRev = Number(conv.lastReactionRev || 0) + 1;
        const nextMutationRev =
          Math.max(Number(conv.lastMutationRev || 0), Number(conv.lastReactionRev || 0)) + 1;
        const updatedMsg = {
          ...msg,
          reactionsByUser,
          reactionRev: nextReactionRev,
          mutationRev: nextMutationRev,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        };

        tx.set(
          msgRef,
          {
            reactionsByUser,
            reactionRev: nextReactionRev,
            mutationRev: nextMutationRev,
            updatedAt: nowIso,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
        tx.set(
          convRef,
          {
            lastReactionRev: nextReactionRev,
            lastMutationRev: nextMutationRev,
            updatedAt: nowIso,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
        tx.set(
          buyerSignalRef,
          buildUpdatedSignalData(
            buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
            convId,
            { lastReactionRev: nextReactionRev, lastMutationRev: nextMutationRev, lastReactionAtMs: nowMs },
            nowMs
          )
        );
        tx.set(
          sellerSignalRef,
          buildUpdatedSignalData(
            sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
            convId,
            { lastReactionRev: nextReactionRev, lastMutationRev: nextMutationRev, lastReactionAtMs: nowMs },
            nowMs
          )
        );

        return {
          msgDoc: updatedMsg,
          otherParticipantLastReadSeq,
          nextEmoji,
          latestReactionRev: nextReactionRev,
          latestMutationRev: nextMutationRev
        };
      }, { maxAttempts: 12 });

      sendJson(res, 200, {
        message: toMessageDto(
          txResult.msgDoc,
          session.uid,
          txResult.otherParticipantLastReadSeq
        ),
        latestReactionRev: txResult.latestReactionRev,
        latestMutationRev: txResult.latestMutationRev
      });
    }
  );

  // ── 9. Edit Sent Message (F1.6) ───────────────────────────────────────────
  router.register(
    'PATCH',
    '/api/conversations/{id}/messages/{messageId}',
    async ({ req, res, params }) => {
      applyNoStoreHeaders(res);
      const { db, config } = getCloudAdmin();
      verifyCsrf(req, config, { requireJsonContentType: true });
      const session = await requireVerified(req, res);

      const convId = validateConversationId(params.id);
      const messageId = validateMessageId(params.messageId);

      await enforceDistributedRateLimit({
        db,
        key: `cloud:msg:edit:${session.uid}`,
        maxAttempts: 30,
        windowSeconds: 60,
        message: 'Too many edit requests. Please pause briefly.'
      });

      const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES);
      rejectSenderInjection(body);
      const validatedBody = validateMessageBody(body?.body);
      const expectedMutationRev = parseOptionalCursor(body?.expectedMutationRev, {
        min: 0,
        name: 'expectedMutationRev'
      });

      const convRef = db.doc(`conversations/${convId}`);
      const msgRef = db.doc(`conversations/${convId}/messages/${messageId}`);

      const txResult = await db.runTransaction(async (tx) => {
        const [convSnap, msgSnap] = await tx.getAll(convRef, msgRef);
        if (!convSnap.exists) {
          throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
        }

        const conv = { id: convSnap.id, ...convSnap.data() };
        const isBuyer = String(conv.buyerId) === String(session.uid);
        const isSeller = String(conv.sellerId) === String(session.uid);
        if (!isBuyer && !isSeller) {
          throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
        }

        if (!msgSnap.exists) {
          throw ApiError.notFound('MESSAGE_NOT_FOUND', 'Message not found.');
        }

        const msg = { id: msgSnap.id, ...msgSnap.data() };
        if (String(msg.senderId) !== String(session.uid)) {
          throw ApiError.forbidden('FORBIDDEN', 'You can only edit your own messages.');
        }
        if (msg.deletedForEveryone) {
          throw ApiError.conflict('MESSAGE_DELETED', 'Deleted messages cannot be edited.');
        }
        if ((msg.messageType || 'text') !== 'text') {
          throw ApiError.badRequest('UNSUPPORTED_MESSAGE_TYPE', 'Only text messages can be edited.');
        }

        const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
        const listingRef = db.doc(`listings/${conv.listingId}`);
        const otherUserRef = db.doc(`users/${otherUid}`);
        const buyerSignalRef = db.doc(`users/${conv.buyerId}/chatSignals/inbox`);
        const sellerSignalRef = db.doc(`users/${conv.sellerId}/chatSignals/inbox`);
        const actorInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);

        const [
          listingSnap,
          otherUserSnap,
          buyerSignalSnap,
          sellerSignalSnap,
          actorInboxSnap
        ] = await tx.getAll(
          listingRef,
          otherUserRef,
          buyerSignalRef,
          sellerSignalRef,
          actorInboxRef
        );

        const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
        const otherUserDoc = otherUserSnap.exists
          ? { id: otherUserSnap.id, ...otherUserSnap.data() }
          : null;
        const actorInboxDoc = actorInboxSnap.exists ? actorInboxSnap.data() : null;
        const clearedSeq = Math.max(0, Number(actorInboxDoc?.clearedThroughSeq || 0));
        if (Number(msg.conversationSeq || 0) <= clearedSeq) {
          throw ApiError.notFound('MESSAGE_NOT_FOUND', 'Message not found.');
        }

        const permission = resolveMessagingPermission(listingDoc, otherUserDoc);
        if (!permission.allowed) {
          throw ApiError.conflict(permission.code, permission.reason);
        }

        const currentMutationRev = Number(msg.mutationRev ?? msg.reactionRev ?? 0);
        if (expectedMutationRev !== null && currentMutationRev !== expectedMutationRev) {
          throw ApiError.conflict(
            'STALE_MESSAGE_VERSION',
            'This message was updated from another session. Refresh before editing again.'
          );
        }

        if (msg.body === validatedBody) {
          return {
            mutated: false,
            msgDoc: msg,
            convDoc: conv,
            listingDoc,
            otherUserDoc,
            actorInboxDoc
          };
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const nextMutationRev =
          Math.max(Number(conv.lastMutationRev || 0), Number(conv.lastReactionRev || 0)) + 1;
        const updatedMsg = {
          ...msg,
          body: validatedBody,
          editedAt: nowIso,
          editedAtMs: nowMs,
          editCount: Number(msg.editCount || 0) + 1,
          mutationRev: nextMutationRev,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        };

        const isLatest = String(conv.lastMessageId || '') === String(messageId);
        const updatedConv = {
          ...conv,
          lastMutationRev: nextMutationRev,
          ...(isLatest
            ? { lastMessagePreview: buildPreview(validatedBody), lastMessageDeleted: false }
            : {}),
          updatedAt: nowIso,
          updatedAtMs: nowMs
        };

        tx.set(
          msgRef,
          {
            body: validatedBody,
            editedAt: nowIso,
            editedAtMs: nowMs,
            editCount: updatedMsg.editCount,
            mutationRev: nextMutationRev,
            updatedAt: nowIso,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
        tx.set(
          convRef,
          {
            lastMutationRev: nextMutationRev,
            ...(isLatest
              ? { lastMessagePreview: buildPreview(validatedBody), lastMessageDeleted: false }
              : {}),
            updatedAt: nowIso,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
        tx.set(
          buyerSignalRef,
          buildUpdatedSignalData(
            buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
            convId,
            { lastMutationRev: nextMutationRev },
            nowMs
          )
        );
        tx.set(
          sellerSignalRef,
          buildUpdatedSignalData(
            sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
            convId,
            { lastMutationRev: nextMutationRev },
            nowMs
          )
        );

        return {
          mutated: true,
          msgDoc: updatedMsg,
          convDoc: updatedConv,
          listingDoc,
          otherUserDoc,
          actorInboxDoc
        };
      });

      let replyPreview = null;
      if (txResult.msgDoc?.replyTo?.messageId) {
        const clearedSeq = Math.max(0, Number(txResult.actorInboxDoc?.clearedThroughSeq || 0));
        const map = await resolveReplyPreviewsForPage(
          db,
          convId,
          session.uid,
          clearedSeq,
          [txResult.msgDoc]
        );
        replyPreview = map.get(String(txResult.msgDoc.replyTo.messageId)) || null;
      }

      const conversationDto = toConversationDto(
        txResult.convDoc,
        txResult.listingDoc,
        txResult.otherUserDoc,
        session.uid,
        txResult.actorInboxDoc
      );

      sendJson(res, 200, {
        message: toMessageDto(
          txResult.msgDoc,
          session.uid,
          conversationDto.otherParticipantLastReadSeq,
          { replyPreview }
        ),
        conversation: conversationDto,
        latestMutationRev: Number(
          txResult.convDoc.lastMutationRev ?? txResult.convDoc.lastReactionRev ?? 0
        )
      });
    }
  );

  // ── 10. Delete Message for Me or Everyone (F1.2 / F1.3) ───────────────────
  router.register(
    'DELETE',
    '/api/conversations/{id}/messages/{messageId}',
    async ({ req, res, params, searchParams }) => {
      applyNoStoreHeaders(res);
      const { db, config } = getCloudAdmin();
      verifyCsrf(req, config, { requireJsonContentType: false });
      const session = await requireVerified(req, res);

      const convId = validateConversationId(params.id);
      const messageId = validateMessageId(params.messageId);

      await enforceDistributedRateLimit({
        db,
        key: `cloud:msg:del:${session.uid}`,
        maxAttempts: 40,
        windowSeconds: 60,
        message: 'Too many message deletion requests. Please pause briefly.'
      });

      const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES, { allowEmpty: true });
      const scope = validateDeleteScope(searchParams.get('scope') ?? body?.scope, 'me');

      const convRef = db.doc(`conversations/${convId}`);
      const msgRef = db.doc(`conversations/${convId}/messages/${messageId}`);

      if (scope === 'everyone') {
        const txResult = await db.runTransaction(async (tx) => {
          const [convSnap, msgSnap] = await tx.getAll(convRef, msgRef);
          if (!convSnap.exists) {
            throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
          }
          const conv = { id: convSnap.id, ...convSnap.data() };
          const isBuyer = String(conv.buyerId) === String(session.uid);
          const isSeller = String(conv.sellerId) === String(session.uid);
          if (!isBuyer && !isSeller) {
            throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
          }
          if (!msgSnap.exists) {
            throw ApiError.notFound('MESSAGE_NOT_FOUND', 'Message not found.');
          }

          const msg = { id: msgSnap.id, ...msgSnap.data() };
          if (String(msg.senderId) !== String(session.uid)) {
            throw ApiError.forbidden(
              'FORBIDDEN',
              'Only the original sender can delete this message for everyone.'
            );
          }

          const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
          const listingRef = db.doc(`listings/${conv.listingId}`);
          const otherUserRef = db.doc(`users/${otherUid}`);
          const buyerSignalRef = db.doc(`users/${conv.buyerId}/chatSignals/inbox`);
          const sellerSignalRef = db.doc(`users/${conv.sellerId}/chatSignals/inbox`);
          const actorInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);
          const recipientInboxRef = db.doc(`users/${otherUid}/conversations/${convId}`);

          const [
            listingSnap,
            otherUserSnap,
            buyerSignalSnap,
            sellerSignalSnap,
            actorInboxSnap
          ] = await tx.getAll(
            listingRef,
            otherUserRef,
            buyerSignalRef,
            sellerSignalRef,
            actorInboxRef
          );

          const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
          const otherUserDoc = otherUserSnap.exists
            ? { id: otherUserSnap.id, ...otherUserSnap.data() }
            : null;
          const actorInboxDoc = actorInboxSnap.exists ? actorInboxSnap.data() : null;

          if (msg.deletedForEveryone) {
            return {
              msgDoc: msg,
              convDoc: conv,
              listingDoc,
              otherUserDoc,
              actorInboxDoc
            };
          }

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const nextReactionRev = Number(conv.lastReactionRev || 0) + 1;
          const nextMutationRev =
            Math.max(Number(conv.lastMutationRev || 0), Number(conv.lastReactionRev || 0)) + 1;

          const otherLastReadSeq = isBuyer
            ? Number(conv.sellerLastReadSeq || 0)
            : Number(conv.buyerLastReadSeq || 0);
          const currentOtherUnread = isBuyer
            ? Math.max(0, Number(conv.sellerUnreadCount || 0))
            : Math.max(0, Number(conv.buyerUnreadCount || 0));
          const msgSeq = Number(msg.conversationSeq || 0);
          const nextOtherUnread =
            msgSeq > otherLastReadSeq ? Math.max(0, currentOtherUnread - 1) : currentOtherUnread;

          const tombstonedMsg = {
            id: msg.id,
            conversationId: convId,
            conversationSeq: msgSeq,
            reactionRev: nextReactionRev,
            mutationRev: nextMutationRev,
            senderId: String(msg.senderId),
            senderName: msg.senderName || 'Student',
            clientMessageId: msg.clientMessageId || null,
            messageType: msg.messageType || 'text',
            body: '',
            deletedForEveryone: true,
            deletedAt: nowIso,
            deletedAtMs: nowMs,
            deletedBy: String(session.uid),
            editedAt: null,
            editedAtMs: 0,
            replyTo: null,
            reactionsByUser: {},
            createdAt: msg.createdAt || nowIso,
            createdAtMs: Number(msg.createdAtMs || nowMs),
            updatedAt: nowIso,
            updatedAtMs: nowMs
          };

          const isLatest = String(conv.lastMessageId || '') === String(messageId);
          const unreadPatch = isBuyer
            ? { sellerUnreadCount: nextOtherUnread }
            : { buyerUnreadCount: nextOtherUnread };
          const convPatch = {
            lastReactionRev: nextReactionRev,
            lastMutationRev: nextMutationRev,
            ...unreadPatch,
            ...(isLatest
              ? { lastMessagePreview: 'This message was deleted.', lastMessageDeleted: true }
              : {}),
            updatedAt: nowIso,
            updatedAtMs: nowMs
          };

          tx.set(msgRef, tombstonedMsg);
          tx.set(convRef, convPatch, { merge: true });
          tx.set(
            recipientInboxRef,
            { unreadCount: nextOtherUnread, updatedAtMs: nowMs },
            { merge: true }
          );
          tx.set(
            buyerSignalRef,
            buildUpdatedSignalData(
              buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
              convId,
              {
                lastReactionRev: nextReactionRev,
                lastMutationRev: nextMutationRev,
                lastReactionAtMs: nowMs
              },
              nowMs
            )
          );
          tx.set(
            sellerSignalRef,
            buildUpdatedSignalData(
              sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
              convId,
              {
                lastReactionRev: nextReactionRev,
                lastMutationRev: nextMutationRev,
                lastReactionAtMs: nowMs
              },
              nowMs
            )
          );

          return {
            msgDoc: tombstonedMsg,
            convDoc: { ...conv, ...convPatch },
            listingDoc,
            otherUserDoc,
            actorInboxDoc
          };
        });

        const conversationDto = toConversationDto(
          txResult.convDoc,
          txResult.listingDoc,
          txResult.otherUserDoc,
          session.uid,
          txResult.actorInboxDoc
        );
        sendJson(res, 200, {
          scope: 'everyone',
          deletedMessageId: messageId,
          message: toMessageDto(
            txResult.msgDoc,
            session.uid,
            conversationDto.otherParticipantLastReadSeq
          ),
          conversation: conversationDto,
          latestMutationRev: Number(txResult.convDoc.lastMutationRev || 0)
        });
        return;
      }

      // scope === 'me' (per-participant persistent hiding)
      const txResult = await db.runTransaction(async (tx) => {
        const convSnap = await tx.get(convRef);
        if (!convSnap.exists) {
          throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
        }
        const conv = { id: convSnap.id, ...convSnap.data() };
        const isBuyer = String(conv.buyerId) === String(session.uid);
        const isSeller = String(conv.sellerId) === String(session.uid);
        if (!isBuyer && !isSeller) {
          throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
        }

        const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
        const userInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);
        const hiddenRef = db.doc(
          `users/${session.uid}/conversations/${convId}/hiddenMessages/${messageId}`
        );
        const userSignalRef = db.doc(`users/${session.uid}/chatSignals/inbox`);
        const listingRef = db.doc(`listings/${conv.listingId}`);
        const otherUserRef = db.doc(`users/${otherUid}`);
        const recentQuery = db
          .collection(`conversations/${convId}/messages`)
          .orderBy('conversationSeq', 'desc')
          .limit(15);
        const hiddenListQuery = db
          .collection(`users/${session.uid}/conversations/${convId}/hiddenMessages`)
          .limit(200);

        const [
          [msgSnap, userInboxSnap, hiddenSnap, userSignalSnap, listingSnap, otherUserSnap],
          recentSnap,
          hiddenListSnap
        ] = await Promise.all([
          tx.getAll(msgRef, userInboxRef, hiddenRef, userSignalRef, listingRef, otherUserRef),
          tx.get(recentQuery),
          tx.get(hiddenListQuery)
        ]);

        if (!msgSnap.exists) {
          throw ApiError.notFound('MESSAGE_NOT_FOUND', 'Message not found.');
        }

        const msg = { id: msgSnap.id, ...msgSnap.data() };
        const userInboxDoc = userInboxSnap.exists ? userInboxSnap.data() : {};
        const clearedSeq = Math.max(0, Number(userInboxDoc?.clearedThroughSeq || 0));
        const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
        const otherUserDoc = otherUserSnap.exists
          ? { id: otherUserSnap.id, ...otherUserSnap.data() }
          : null;

        if (hiddenSnap.exists || Number(msg.conversationSeq || 0) <= clearedSeq) {
          return {
            alreadyHidden: true,
            convDoc: conv,
            listingDoc,
            otherUserDoc,
            userInboxDoc
          };
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const msgSeq = Number(msg.conversationSeq || 0);
        const myLastReadSeq = isBuyer
          ? Number(conv.buyerLastReadSeq || 0)
          : Number(conv.sellerLastReadSeq || 0);
        const currentMyUnread = isBuyer
          ? Math.max(0, Number(conv.buyerUnreadCount || 0))
          : Math.max(0, Number(conv.sellerUnreadCount || 0));
        const shouldDecrementUnread =
          String(msg.senderId) !== String(session.uid) &&
          msgSeq > myLastReadSeq &&
          !msg.deletedForEveryone;
        const nextMyUnread = shouldDecrementUnread
          ? Math.max(0, currentMyUnread - 1)
          : currentMyUnread;

        const hiddenIds = new Set(hiddenListSnap.docs.map((d) => d.id));
        hiddenIds.add(messageId);

        let customPreviewPatch = {};
        if (String(conv.lastMessageId || '') === String(messageId)) {
          const fallbackVisible = recentSnap.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .find((m) => Number(m.conversationSeq || 0) > clearedSeq && !hiddenIds.has(m.id));
          customPreviewPatch = {
            customLastMessageSeq: Number(conv.lastMessageSeq || 0),
            customLastMessagePreview: fallbackVisible
              ? fallbackVisible.deletedForEveryone
                ? 'This message was deleted.'
                : buildPreview(fallbackVisible.body)
              : '',
            customLastMessageDeleted: Boolean(fallbackVisible?.deletedForEveryone)
          };
        }

        const convUnreadPatch = isBuyer
          ? { buyerUnreadCount: nextMyUnread }
          : { sellerUnreadCount: nextMyUnread };
        const updatedInboxDoc = {
          ...userInboxDoc,
          unreadCount: nextMyUnread,
          ...customPreviewPatch,
          updatedAtMs: nowMs
        };

        tx.set(hiddenRef, {
          messageId,
          conversationSeq: msgSeq,
          hiddenAt: nowIso,
          hiddenAtMs: nowMs
        });
        tx.set(convRef, { ...convUnreadPatch, updatedAt: nowIso, updatedAtMs: nowMs }, { merge: true });
        tx.set(userInboxRef, updatedInboxDoc, { merge: true });
        tx.set(
          userSignalRef,
          buildUpdatedSignalData(
            userSignalSnap.exists ? userSignalSnap.data() : null,
            convId,
            {
              hiddenRev:
                Number(userSignalSnap.data()?.recentChanges?.[convId]?.hiddenRev || 0) + 1
            },
            nowMs
          )
        );

        return {
          alreadyHidden: false,
          convDoc: { ...conv, ...convUnreadPatch },
          listingDoc,
          otherUserDoc,
          userInboxDoc: updatedInboxDoc
        };
      });

      const summary = await fetchUnreadSummaryForUser(db, session.uid);
      const conversationDto = toConversationDto(
        txResult.convDoc,
        txResult.listingDoc,
        txResult.otherUserDoc,
        session.uid,
        txResult.userInboxDoc
      );

      sendJson(res, 200, {
        scope: 'me',
        deletedMessageId: messageId,
        alreadyHidden: txResult.alreadyHidden,
        conversation: conversationDto,
        ...summary
      });
    }
  );

  // ── 11. Clear Chat History for Requesting Participant (F1.4) ──────────────
  router.register('POST', '/api/conversations/{id}/clear', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);
    const convId = validateConversationId(params.id);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:msg:clear:${session.uid}`,
      maxAttempts: 15,
      windowSeconds: 60,
      message: 'Too many clear-chat requests. Please wait a moment.'
    });

    const convRef = db.doc(`conversations/${convId}`);
    const txResult = await db.runTransaction(async (tx) => {
      const convSnap = await tx.get(convRef);
      if (!convSnap.exists) {
        throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }

      const conv = { id: convSnap.id, ...convSnap.data() };
      const isBuyer = String(conv.buyerId) === String(session.uid);
      const isSeller = String(conv.sellerId) === String(session.uid);
      if (!isBuyer && !isSeller) {
        throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }

      const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
      const userInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);
      const userSignalRef = db.doc(`users/${session.uid}/chatSignals/inbox`);
      const listingRef = db.doc(`listings/${conv.listingId}`);
      const otherUserRef = db.doc(`users/${otherUid}`);

      const [userInboxSnap, userSignalSnap, listingSnap, otherUserSnap] = await tx.getAll(
        userInboxRef,
        userSignalRef,
        listingRef,
        otherUserRef
      );

      const userInboxDoc = userInboxSnap.exists ? userInboxSnap.data() : {};
      const clearSeq = Math.max(
        Number(userInboxDoc?.clearedThroughSeq || 0),
        Number(conv.lastMessageSeq || 0)
      );
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const unreadPatch = isBuyer ? { buyerUnreadCount: 0 } : { sellerUnreadCount: 0 };
      const updatedInboxDoc = {
        ...userInboxDoc,
        conversationId: convId,
        listingId: String(conv.listingId),
        otherParticipantId: otherUid,
        role: isBuyer ? 'buyer' : 'seller',
        clearedThroughSeq: clearSeq,
        clearedAt: nowIso,
        clearedAtMs: nowMs,
        customLastMessageSeq: clearSeq,
        customLastMessagePreview: '',
        customLastMessageDeleted: false,
        unreadCount: 0,
        updatedAtMs: nowMs
      };

      tx.set(convRef, { ...unreadPatch, updatedAt: nowIso, updatedAtMs: nowMs }, { merge: true });
      tx.set(userInboxRef, updatedInboxDoc, { merge: true });
      tx.set(
        userSignalRef,
        buildUpdatedSignalData(
          userSignalSnap.exists ? userSignalSnap.data() : null,
          convId,
          { clearedThroughSeq: clearSeq },
          nowMs
        )
      );

      return {
        clearSeq,
        convDoc: { ...conv, ...unreadPatch },
        listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
        otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
        userInboxDoc: updatedInboxDoc
      };
    });

    const summary = await fetchUnreadSummaryForUser(db, session.uid);

    sendJson(res, 200, {
      clearedThroughSeq: txResult.clearSeq,
      conversation: toConversationDto(
        txResult.convDoc,
        txResult.listingDoc,
        txResult.otherUserDoc,
        session.uid,
        txResult.userInboxDoc
      ),
      ...summary
    });
  });

  // ── 12. Archive / Unarchive Conversation (F1.8) ───────────────────────────
  router.register('PATCH', '/api/conversations/{id}/archive', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);
    const convId = validateConversationId(params.id);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:msg:archive:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many archive requests. Please pause briefly.'
    });

    const body = await readJsonBody(req, MAX_MESSAGE_JSON_BODY_BYTES);
    const archived = validateArchiveFlag(body?.archived);

    const convRef = db.doc(`conversations/${convId}`);
    const txResult = await db.runTransaction(async (tx) => {
      const convSnap = await tx.get(convRef);
      if (!convSnap.exists) {
        throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }

      const conv = { id: convSnap.id, ...convSnap.data() };
      const isBuyer = String(conv.buyerId) === String(session.uid);
      const isSeller = String(conv.sellerId) === String(session.uid);
      if (!isBuyer && !isSeller) {
        throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }

      const otherUid = isBuyer ? String(conv.sellerId) : String(conv.buyerId);
      const userInboxRef = db.doc(`users/${session.uid}/conversations/${convId}`);
      const userSignalRef = db.doc(`users/${session.uid}/chatSignals/inbox`);
      const listingRef = db.doc(`listings/${conv.listingId}`);
      const otherUserRef = db.doc(`users/${otherUid}`);

      const [userInboxSnap, userSignalSnap, listingSnap, otherUserSnap] = await tx.getAll(
        userInboxRef,
        userSignalRef,
        listingRef,
        otherUserRef
      );

      const userInboxDoc = userInboxSnap.exists ? userInboxSnap.data() : {};
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const updatedInboxDoc = {
        ...userInboxDoc,
        conversationId: convId,
        listingId: String(conv.listingId),
        otherParticipantId: otherUid,
        role: isBuyer ? 'buyer' : 'seller',
        archived,
        archivedAt: archived ? nowIso : null,
        archivedAtMs: archived ? nowMs : null,
        updatedAtMs: nowMs
      };

      tx.set(userInboxRef, updatedInboxDoc, { merge: true });
      tx.set(
        userSignalRef,
        buildUpdatedSignalData(
          userSignalSnap.exists ? userSignalSnap.data() : null,
          convId,
          {
            archiveRev: Number(userSignalSnap.data()?.recentChanges?.[convId]?.archiveRev || 0) + 1
          },
          nowMs
        )
      );

      return {
        convDoc: conv,
        listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
        otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
        userInboxDoc: updatedInboxDoc
      };
    });

    sendJson(res, 200, {
      archived,
      conversation: toConversationDto(
        txResult.convDoc,
        txResult.listingDoc,
        txResult.otherUserDoc,
        session.uid,
        txResult.userInboxDoc
      )
    });
  });
}
