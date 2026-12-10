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
  validateClientMessageId,
  validateConversationId,
  validateMessageBody,
  validateMessageId,
  validateMessageType,
  validateReactionAction,
  validateReactionEmoji
} from '../messagingValidators.js';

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
  onBeforeCommit = null
}) {
  const convId = validateConversationId(conversationId);
  validateMessageType(type);
  const cleanClientMessageId = validateClientMessageId(clientMessageId);
  const validatedBody = validateMessageBody(body);
  const bodyHash = sha256Hex(validatedBody);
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

    // Execute ALL remaining reads strictly before ANY writes
    const [idemSnap, listingSnap, otherUserSnap, buyerSignalSnap, sellerSignalSnap] =
      await tx.getAll(idemRef, listingRef, otherUserRef, buyerSignalRef, sellerSignalRef);

    const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
    const otherUserDoc = otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null;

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
          otherUserDoc
        };
      }
    }

    const permission = resolveMessagingPermission(listingDoc, otherUserDoc);
    if (!permission.allowed) {
      throw ApiError.conflict(permission.code, permission.reason);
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
      senderId: String(actorUid),
      senderName: actorName || (isBuyer ? conv.buyerName : conv.sellerName) || 'Campus Member',
      clientMessageId: cleanClientMessageId,
      messageType: 'text',
      body: validatedBody,
      reactionsByUser: {},
      createdAt: nowIso,
      createdAtMs: nowMs,
      updatedAt: nowIso,
      updatedAtMs: nowMs
    };

    const updatedConv = {
      ...conv,
      lastMessageSeq: nextSeq,
      lastMessageId: msgId,
      lastMessagePreview: preview,
      lastMessageSenderId: String(actorUid),
      lastMessageAt: nowIso,
      lastMessageAtMs: nowMs,
      lastActivityAt: nowIso,
      lastActivityMs: nowMs,
      buyerLastReadSeq: nextBuyerReadSeq,
      sellerLastReadSeq: nextSellerReadSeq,
      buyerUnreadCount: nextBuyerUnread,
      sellerUnreadCount: nextSellerUnread,
      updatedAt: nowIso,
      updatedAtMs: nowMs
    };

    const msgRef = db.doc(`conversations/${convId}/messages/${msgId}`);
    const buyerInboxRef = db.doc(`users/${conv.buyerId}/conversations/${convId}`);
    const sellerInboxRef = db.doc(`users/${conv.sellerId}/conversations/${convId}`);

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
        updatedAtMs: nowMs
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
        updatedAtMs: nowMs
      },
      { merge: true }
    );

    tx.set(
      buyerSignalRef,
      buildUpdatedSignalData(
        buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
        convId,
        { lastMessageSeq: nextSeq },
        nowMs
      )
    );
    tx.set(
      sellerSignalRef,
      buildUpdatedSignalData(
        sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
        convId,
        { lastMessageSeq: nextSeq },
        nowMs
      )
    );

    return {
      idempotentReplay: false,
      msgDoc,
      convDoc: updatedConv,
      listingDoc,
      otherUserDoc
    };
  });

  const conversationDto = toConversationDto(
    txResult.convDoc,
    txResult.listingDoc,
    txResult.otherUserDoc,
    actorUid
  );
  const messageDto = toMessageDto(
    txResult.msgDoc,
    actorUid,
    conversationDto.otherParticipantLastReadSeq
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

  // ── 2. User-Scoped Paginated Inbox ────────────────────────────────────────
  router.register('GET', '/api/conversations', async ({ req, res, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const page = parseBoundedInt(searchParams.get('page'), 1, { min: 1, max: 500 });
    const pageSize = parseBoundedInt(searchParams.get('pageSize'), DEFAULT_CONVERSATIONS_PAGE_SIZE, {
      min: 1,
      max: MAX_CONVERSATIONS_PAGE_SIZE
    });
    const offset = (page - 1) * pageSize;

    const inboxCol = db.collection(`users/${session.uid}/conversations`);
    const [countSnap, pageSnap] = await Promise.all([
      inboxCol.count().get(),
      inboxCol.orderBy('lastActivityMs', 'desc').offset(offset).limit(pageSize).get()
    ]);

    const total = Number(countSnap.data()?.count || 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

    if (pageSnap.empty) {
      sendJson(res, 200, {
        items: [],
        pagination: { page, pageSize, total, totalPages }
      });
      return;
    }

    const convRefs = pageSnap.docs.map((d) => db.doc(`conversations/${d.id}`));
    const convSnaps = await db.getAll(...convRefs);
    const convDocs = convSnaps
      .filter((s) => s.exists)
      .map((s) => ({ id: s.id, ...s.data() }));

    if (convDocs.length === 0) {
      sendJson(res, 200, {
        items: [],
        pagination: { page, pageSize, total, totalPages }
      });
      return;
    }

    const listingIds = [...new Set(convDocs.map((c) => String(c.listingId)))];
    const otherUserIds = [
      ...new Set(
        convDocs.map((c) =>
          String(c.buyerId) === String(session.uid) ? String(c.sellerId) : String(c.buyerId)
        )
      )
    ];

    const [listingSnaps, userSnaps] = await Promise.all([
      db.getAll(...listingIds.map((id) => db.doc(`listings/${id}`))),
      db.getAll(...otherUserIds.map((id) => db.doc(`users/${id}`)))
    ]);

    const listingMap = new Map();
    for (const s of listingSnaps) {
      if (s.exists) listingMap.set(s.id, { id: s.id, ...s.data() });
    }
    const userMap = new Map();
    for (const s of userSnaps) {
      if (s.exists) userMap.set(s.id, { id: s.id, ...s.data() });
    }

    const items = convDocs.map((convDoc) => {
      const otherUid =
        String(convDoc.buyerId) === String(session.uid)
          ? String(convDoc.sellerId)
          : String(convDoc.buyerId);
      return toConversationDto(
        convDoc,
        listingMap.get(String(convDoc.listingId)) || null,
        userMap.get(otherUid) || null,
        session.uid
      );
    });

    sendJson(res, 200, {
      items,
      pagination: { page, pageSize, total, totalPages }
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
    const [listingSnap, otherUserSnap] = await db.getAll(
      db.doc(`listings/${convDoc.listingId}`),
      db.doc(`users/${otherUid}`)
    );

    sendJson(res, 200, {
      conversation: toConversationDto(
        convDoc,
        listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
        otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
        session.uid
      )
    });
  });

  // ── 5. Paginated, Incremental & Reaction-Delta Message History ────────────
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

    const cursorModes = [
      beforeSeq !== null,
      afterSeq !== null,
      updatedAfterMs !== null,
      afterReactionRev !== null
    ].filter(Boolean).length;
    if (cursorModes > 1) {
      throw ApiError.badRequest(
        'INVALID_CURSOR',
        'Specify at most one cursor parameter among beforeSeq, afterSeq, updatedAfterMs, or afterReactionRev.'
      );
    }

    const convSnap = await db.doc(`conversations/${convId}`).get();
    if (!convSnap.exists) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }
    const convDoc = convSnap.data();
    const isBuyer = String(convDoc.buyerId) === String(session.uid);
    const isSeller = String(convDoc.sellerId) === String(session.uid);
    if (!isBuyer && !isSeller) {
      throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }

    const myLastReadSeq = isBuyer
      ? Number(convDoc.buyerLastReadSeq || 0)
      : Number(convDoc.sellerLastReadSeq || 0);
    const otherParticipantLastReadSeq = isBuyer
      ? Number(convDoc.sellerLastReadSeq || 0)
      : Number(convDoc.buyerLastReadSeq || 0);
    const latestSeq = Number(convDoc.lastMessageSeq || 0);

    const messagesCol = db.collection(`conversations/${convId}/messages`);
    let snap;
    let descending = false;

    if (afterReactionRev !== null) {
      snap = await messagesCol
        .where('reactionRev', '>', afterReactionRev)
        .orderBy('reactionRev', 'asc')
        .limit(limit + 1)
        .get();
    } else if (updatedAfterMs !== null) {
      snap = await messagesCol
        .where('updatedAtMs', '>', updatedAfterMs)
        .orderBy('updatedAtMs', 'asc')
        .limit(limit + 1)
        .get();
    } else if (afterSeq !== null) {
      snap = await messagesCol
        .where('conversationSeq', '>', afterSeq)
        .orderBy('conversationSeq', 'asc')
        .limit(limit + 1)
        .get();
    } else if (beforeSeq !== null) {
      descending = true;
      snap = await messagesCol
        .where('conversationSeq', '<', beforeSeq)
        .orderBy('conversationSeq', 'desc')
        .limit(limit + 1)
        .get();
    } else {
      descending = true;
      snap = await messagesCol
        .orderBy('conversationSeq', 'desc')
        .limit(limit + 1)
        .get();
    }

    const hasMore = snap.docs.length > limit;
    const rawSlice = snap.docs.slice(0, limit).map((d) => ({ id: d.id, ...d.data() }));
    const orderedDocs = descending ? [...rawSlice].reverse() : rawSlice;
    if (afterReactionRev !== null || updatedAfterMs !== null) {
      orderedDocs.sort((a, b) => Number(a.conversationSeq || 0) - Number(b.conversationSeq || 0));
    }

    const items = orderedDocs.map((m) =>
      toMessageDto(m, session.uid, otherParticipantLastReadSeq)
    );

    const latestReactionRev = Number(convDoc.lastReactionRev || 0);
    let nextCursor = null;
    if (afterReactionRev !== null && rawSlice.length > 0) {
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
      myLastReadSeq,
      otherParticipantLastReadSeq,
      ...(afterReactionRev !== null && rawSlice.length > 0 ? { maxReactionRev: nextCursor } : {}),
      ...(updatedAfterMs !== null && rawSlice.length > 0 ? { maxUpdatedAtMs: nextCursor } : {})
    });
  });

  // ── 6. Atomic Idempotent Message Submission ───────────────────────────────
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
      type: body?.type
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

      let remainingUnread = currentUnread;
      let tailSnap = null;
      const reads = [listingRef, otherUserRef, otherSignalRef];

      if (nextReadSeq >= latestSeq) {
        remainingUnread = 0;
      } else if (nextReadSeq > currentReadSeq) {
        const tailQuery = db
          .collection(`conversations/${convId}/messages`)
          .where('conversationSeq', '>', nextReadSeq)
          .orderBy('conversationSeq', 'asc');
        const [metaSnaps, qSnap] = await Promise.all([tx.getAll(...reads), tx.get(tailQuery)]);
        tailSnap = qSnap;
        const [listingSnap, otherUserSnap, otherSignalSnap] = metaSnaps;

        let count = 0;
        for (const mSnap of tailSnap.docs) {
          if (String(mSnap.data()?.senderId || '') !== String(session.uid)) {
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
            db.doc(`users/${session.uid}/conversations/${convId}`),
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
            myLastReadSeq: nextReadSeq,
            unreadCount: remainingUnread
          };
        }

        return {
          convDoc: conv,
          listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
          otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
          myLastReadSeq: nextReadSeq,
          unreadCount: remainingUnread
        };
      }

      const [listingSnap, otherUserSnap, otherSignalSnap] = await tx.getAll(...reads);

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
          db.doc(`users/${session.uid}/conversations/${convId}`),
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
          myLastReadSeq: nextReadSeq,
          unreadCount: remainingUnread
        };
      }

      return {
        convDoc: conv,
        listingDoc: listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null,
        otherUserDoc: otherUserSnap.exists ? { id: otherUserSnap.id, ...otherUserSnap.data() } : null,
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
        session.uid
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

        const [listingSnap, otherUserSnap, buyerSignalSnap, sellerSignalSnap] = await tx.getAll(
          listingRef,
          otherUserRef,
          buyerSignalRef,
          sellerSignalRef
        );

        const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;
        const otherUserDoc = otherUserSnap.exists
          ? { id: otherUserSnap.id, ...otherUserSnap.data() }
          : null;

        const permission = resolveMessagingPermission(listingDoc, otherUserDoc);
        if (!permission.allowed) {
          throw ApiError.conflict(permission.code, permission.reason);
        }

        const msg = { id: msgSnap.id, ...msgSnap.data() };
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
            latestReactionRev: Number(conv.lastReactionRev || 0)
          };
        }

        const nextReactionRev = Number(conv.lastReactionRev || 0) + 1;
        const updatedMsg = {
          ...msg,
          reactionsByUser,
          reactionRev: nextReactionRev,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        };

        tx.set(
          msgRef,
          { reactionsByUser, reactionRev: nextReactionRev, updatedAt: nowIso, updatedAtMs: nowMs },
          { merge: true }
        );
        tx.set(
          convRef,
          { lastReactionRev: nextReactionRev, updatedAt: nowIso, updatedAtMs: nowMs },
          { merge: true }
        );
        tx.set(
          buyerSignalRef,
          buildUpdatedSignalData(
            buyerSignalSnap.exists ? buyerSignalSnap.data() : null,
            convId,
            { lastReactionRev: nextReactionRev, lastReactionAtMs: nowMs },
            nowMs
          )
        );
        tx.set(
          sellerSignalRef,
          buildUpdatedSignalData(
            sellerSignalSnap.exists ? sellerSignalSnap.data() : null,
            convId,
            { lastReactionRev: nextReactionRev, lastReactionAtMs: nowMs },
            nowMs
          )
        );

        return {
          msgDoc: updatedMsg,
          otherParticipantLastReadSeq,
          nextEmoji,
          latestReactionRev: nextReactionRev
        };
      });

      sendJson(res, 200, {
        message: toMessageDto(
          txResult.msgDoc,
          session.uid,
          txResult.otherParticipantLastReadSeq
        ),
        latestReactionRev: txResult.latestReactionRev
      });
    }
  );
}
