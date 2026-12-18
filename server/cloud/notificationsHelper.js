/**
 * UniMart Cloud Mode — Unified Persistent Notification & Realtime Signal Helper (F2)
 *
 * Guarantees:
 *   - Deterministic notification document IDs (`notif_${eventId}`) prevent duplicate rows on retries.
 *   - Never overwrites an already-delivered notification (preserves read state and prevents duplicate signal bumps).
 *   - Bumps existing `/users/{uid}/chatSignals/inbox` (`notifSeq` + metadata + optional `adminSummaryRev`)
 *     so the existing single Firestore listener delivers realtime updates without extra connections.
 *   - Excludes suspended or unverified users/admins automatically.
 */

const ADMIN_LIST_CAP = 25;

export async function listActiveAdminUids(db, { excludeUid = null } = {}) {
  const snap = await db
    .collection('users')
    .where('role', '==', 'admin')
    .where('accountStatus', '==', 'active')
    .limit(ADMIN_LIST_CAP)
    .get();

  const uids = [];
  for (const doc of snap.docs) {
    const d = doc.data() || {};
    if (d.emailVerified !== true || d.profileComplete !== true) continue;
    if (excludeUid && String(doc.id) === String(excludeUid)) continue;
    uids.push(String(doc.id));
  }
  return uids;
}

export async function dispatchNotificationsToRecipients(
  db,
  {
    recipientUids,
    eventId,
    category = 'system',
    type = 'notification',
    title,
    message,
    listingId = null,
    reportId = null,
    feedbackId = null,
    linkTo = null,
    workspaceModeRequired = null,
    meta = null,
    nowIso = new Date().toISOString(),
    nowMs = Date.now(),
    bumpAdminSummary = false
  }
) {
  const uniqueUids = [...new Set((recipientUids || []).map((u) => String(u)).filter(Boolean))];
  if (uniqueUids.length === 0 || !eventId) return { deliveredCount: 0 };

  const notifId = `notif_${String(eventId).replace(/[^A-Za-z0-9._:-]/g, '_')}`;
  let deliveredCount = 0;

  // Dispatch in small bounded concurrency batches to stay well within Firestore limits
  const BATCH_SIZE = 10;
  for (let i = 0; i < uniqueUids.length; i += BATCH_SIZE) {
    const chunk = uniqueUids.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      chunk.map((uid) =>
        db.runTransaction(async (tx) => {
          const notifRef = db.doc(`users/${uid}/notifications/${notifId}`);
          const signalRef = db.doc(`users/${uid}/chatSignals/inbox`);
          const [notifSnap, signalSnap] = await tx.getAll(notifRef, signalRef);

          if (notifSnap.exists) {
            return false;
          }

          tx.set(notifRef, {
            id: notifId,
            recipientUid: uid,
            category,
            type,
            title: String(title || 'Notification'),
            message: String(message || ''),
            listingId: listingId != null ? String(listingId) : null,
            reportId: reportId != null ? String(reportId) : null,
            feedbackId: feedbackId != null ? String(feedbackId) : null,
            linkTo: linkTo || null,
            workspaceModeRequired: workspaceModeRequired || null,
            ...(meta && typeof meta === 'object' ? { meta } : {}),
            read: false,
            readAt: null,
            createdAt: nowIso,
            createdAtMs: nowMs
          });

          const curSig = signalSnap.exists ? signalSnap.data() || {} : {};
          const nextNotifSeq = Number(curSig.notifSeq || 0) + 1;
          const nextAdminRev = bumpAdminSummary
            ? Number(curSig.adminSummaryRev || 0) + 1
            : Number(curSig.adminSummaryRev || 0);

          tx.set(
            signalRef,
            {
              notifSeq: nextNotifSeq,
              lastNotifId: notifId,
              lastNotifCategory: category,
              lastNotifType: type,
              lastNotifTitle: String(title || 'Notification').slice(0, 120),
              lastNotifDesc: String(message || '').slice(0, 160),
              lastNotifLinkTo: linkTo || null,
              lastNotifWorkspaceModeRequired: workspaceModeRequired || null,
              lastNotifAtMs: nowMs,
              ...(bumpAdminSummary ? { adminSummaryRev: nextAdminRev } : {}),
              updatedAtMs: nowMs
            },
            { merge: true }
          );

          return true;
        })
      )
    );
    deliveredCount += results.filter(Boolean).length;
  }

  return { notifId, deliveredCount };
}

export async function notifyActiveAdmins(
  db,
  {
    eventId,
    category = 'admin_moderation',
    type,
    title,
    message,
    listingId = null,
    reportId = null,
    feedbackId = null,
    linkTo = '/admin',
    meta = null,
    excludeUid = null,
    nowIso = new Date().toISOString(),
    nowMs = Date.now()
  }
) {
  const adminUids = await listActiveAdminUids(db, { excludeUid });
  if (adminUids.length === 0) return { deliveredCount: 0 };

  return dispatchNotificationsToRecipients(db, {
    recipientUids: adminUids,
    eventId,
    category,
    type,
    title,
    message,
    listingId,
    reportId,
    feedbackId,
    linkTo,
    workspaceModeRequired: 'admin',
    meta,
    nowIso,
    nowMs,
    bumpAdminSummary: true
  });
}

export async function bumpAdminSummarySignals(db, { nowMs = Date.now() } = {}) {
  const adminUids = await listActiveAdminUids(db);
  if (adminUids.length === 0) return 0;

  await Promise.all(
    adminUids.map((uid) =>
      db.runTransaction(async (tx) => {
        const signalRef = db.doc(`users/${uid}/chatSignals/inbox`);
        const snap = await tx.get(signalRef);
        const cur = snap.exists ? snap.data() || {} : {};
        tx.set(
          signalRef,
          {
            adminSummaryRev: Number(cur.adminSummaryRev || 0) + 1,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
      })
    )
  );
  return adminUids.length;
}

export async function bumpRecipientNotificationSignal(
  db,
  {
    recipientUid,
    notifId,
    category = 'moderation',
    type = 'notification',
    title = 'Notification',
    message = '',
    linkTo = null,
    workspaceModeRequired = null,
    nowMs = Date.now()
  }
) {
  if (!recipientUid) return;
  await db.runTransaction(async (tx) => {
    const signalRef = db.doc(`users/${recipientUid}/chatSignals/inbox`);
    const snap = await tx.get(signalRef);
    const cur = snap.exists ? snap.data() || {} : {};
    tx.set(
      signalRef,
      {
        notifSeq: Number(cur.notifSeq || 0) + 1,
        lastNotifId: notifId || null,
        lastNotifCategory: category,
        lastNotifType: type,
        lastNotifTitle: String(title || 'Notification').slice(0, 120),
        lastNotifDesc: String(message || '').slice(0, 160),
        lastNotifLinkTo: linkTo || null,
        lastNotifWorkspaceModeRequired: workspaceModeRequired || null,
        lastNotifAtMs: nowMs,
        updatedAtMs: nowMs
      },
      { merge: true }
    );
  });
}
