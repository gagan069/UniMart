/**
 * UniMart Cloud Mode — Server-Authoritative Administrator Provisioning & Account Control CLI
 *
 * Single authoritative role source: Cloud Firestore `users/{uid}.role` ('student' | 'admin').
 * Custom claims are mirrored strictly as secondary metadata (never trusted alone).
 *
 * Usage:
 *   node scripts/cloud-admin-provision.mjs --email <user@chitkara.edu.in> --role admin [--confirm]
 *   node scripts/cloud-admin-provision.mjs --email <user@chitkara.edu.in> --role student [--confirm]
 *   node scripts/cloud-admin-provision.mjs --email <user@chitkara.edu.in> --suspend [--confirm]
 *   node scripts/cloud-admin-provision.mjs --email <user@chitkara.edu.in> --unsuspend [--confirm]
 *   node scripts/cloud-admin-provision.mjs --email <user@chitkara.edu.in> --revoke-sessions [--confirm]
 *
 * Safeguards:
 *   - Requires an existing Firebase Auth account with a verified @chitkara.edu.in email.
 *   - Requires a completed student profile in Firestore `users/{uid}` before role change.
 *   - No hardcoded passwords, no automatic email-based promotion, no public HTTP endpoint.
 *   - Prompts for interactive confirmation unless `--confirm` is explicitly passed.
 */

import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { getCloudAdmin } from '../server/cloud/firebaseAdmin.js';
import { normalizeChitkaraEmail } from '../server/cloud/validators.js';

function parseArgs(argv) {
  const args = {
    email: null,
    role: null,
    dualMode: null,
    suspend: false,
    unsuspend: false,
    revokeSessions: false,
    confirm: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--email' && argv[i + 1]) {
      args.email = argv[++i];
    } else if (token === '--role' && argv[i + 1]) {
      args.role = argv[++i].trim().toLowerCase();
    } else if (token === '--dual-mode' && argv[i + 1]) {
      args.dualMode = argv[++i].trim().toLowerCase();
    } else if (token === '--suspend') {
      args.suspend = true;
    } else if (token === '--unsuspend') {
      args.unsuspend = true;
    } else if (token === '--revoke-sessions') {
      args.revokeSessions = true;
    } else if (token === '--confirm') {
      args.confirm = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${token}`);
    }
  }
  return args;
}

function printUsage() {
  console.log(`
UniMart Cloud Admin Provisioning CLI

Usage:
  node scripts/cloud-admin-provision.mjs --email <email@chitkara.edu.in> --role admin|student [--confirm]
  node scripts/cloud-admin-provision.mjs --email <email@chitkara.edu.in> --dual-mode on|off [--confirm]
  node scripts/cloud-admin-provision.mjs --email <email@chitkara.edu.in> --suspend|--unsuspend [--confirm]
  node scripts/cloud-admin-provision.mjs --email <email@chitkara.edu.in> --revoke-sessions [--confirm]
`);
}

async function promptConfirmation(summaryLine) {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`${summaryLine}\nType "YES" to apply this change: `);
    return answer.trim() === 'YES';
  } finally {
    rl.close();
  }
}

export async function runAdminProvisionCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    printUsage();
    return { ok: true, help: true };
  }

  if (!args.email) {
    throw new Error('--email <verified@chitkara.edu.in> is required.');
  }
  const normalizedEmail = normalizeChitkaraEmail(args.email);

  const actions = [
    args.role !== null,
    args.dualMode !== null,
    args.suspend,
    args.unsuspend,
    args.revokeSessions
  ].filter(Boolean);

  if (actions.length !== 1) {
    throw new Error(
      'Specify exactly one action: --role <admin|student>, --dual-mode <on|off>, --suspend, --unsuspend, or --revoke-sessions.'
    );
  }
  if (args.role !== null && args.role !== 'admin' && args.role !== 'student') {
    throw new Error('--role must be either "admin" or "student".');
  }
  if (args.dualMode !== null && args.dualMode !== 'on' && args.dualMode !== 'off') {
    throw new Error('--dual-mode must be either "on" or "off".');
  }

  const { auth, db } = getCloudAdmin();
  let fbUser;
  try {
    fbUser = await auth.getUserByEmail(normalizedEmail);
  } catch {
    throw new Error(`No Firebase Authentication user found for ${normalizedEmail}.`);
  }

  if (!fbUser.emailVerified) {
    throw new Error(`Refusing action: ${normalizedEmail} is not email-verified in Firebase Authentication.`);
  }

  const userRef = db.doc(`users/${fbUser.uid}`);
  const userSnap = await userRef.get();
  if (!userSnap.exists || userSnap.data()?.profileComplete !== true) {
    throw new Error(
      `Refusing action: ${normalizedEmail} (uid=${fbUser.uid}) does not have a completed student profile in Firestore.`
    );
  }

  const current = userSnap.data();
  if (args.dualMode !== null && current.role !== 'admin') {
    throw new Error(
      `Refusing action: ${normalizedEmail} is currently a "${current.role}". Grant --role admin before setting --dual-mode.`
    );
  }
  if (args.dualMode === 'on' && current.accountStatus !== 'active') {
    throw new Error(`Refusing action: ${normalizedEmail} is ${current.accountStatus}; unsuspend before enabling dual-mode.`);
  }

  let summaryLine = '';
  if (args.role) {
    summaryLine = `Change authoritative Firestore role for ${normalizedEmail} (uid=${fbUser.uid}, studentId=${current.studentId}) from "${current.role}" -> "${args.role}"`;
  } else if (args.dualMode !== null) {
    summaryLine = `Set dual-mode Student/Admin capability for ${normalizedEmail} (uid=${fbUser.uid}, studentId=${current.studentId}) from "${Boolean(current.canUseStudentMode)}" -> "${args.dualMode === 'on'}"`;
  } else if (args.suspend) {
    summaryLine = `SUSPEND account ${normalizedEmail} (uid=${fbUser.uid}) and revoke all active sessions`;
  } else if (args.unsuspend) {
    summaryLine = `REACTIVATE account ${normalizedEmail} (uid=${fbUser.uid})`;
  } else if (args.revokeSessions) {
    summaryLine = `REVOKE ALL active sessions globally for ${normalizedEmail} (uid=${fbUser.uid})`;
  }

  if (!args.confirm) {
    const approved = await promptConfirmation(summaryLine);
    if (!approved) {
      console.log('Aborted: no changes were made.');
      return { ok: false, aborted: true };
    }
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (args.role) {
    const clearDualMode = args.role === 'student' ? { canUseStudentMode: false } : {};
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists || snap.data()?.profileComplete !== true) {
        throw new Error('User profile missing during transaction.');
      }
      tx.update(userRef, {
        role: args.role,
        ...clearDualMode,
        updatedAt: nowIso
      });
    });
    // Mirror custom claim purely as secondary metadata (Firestore `users/{uid}.role` remains authoritative)
    const existingClaims = fbUser.customClaims || {};
    await auth.setCustomUserClaims(fbUser.uid, {
      ...existingClaims,
      role: args.role,
      ...(args.role === 'student' ? { dualMode: false } : {})
    });
    console.log(`[OK] Updated role for ${normalizedEmail} (uid=${fbUser.uid}) -> ${args.role}`);
    return { ok: true, uid: fbUser.uid, role: args.role };
  }

  if (args.dualMode !== null) {
    const enabled = args.dualMode === 'on';
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists || snap.data()?.profileComplete !== true) {
        throw new Error('User profile missing during transaction.');
      }
      if (snap.data()?.role !== 'admin') {
        throw new Error('Only administrator accounts can enable dual-mode capability.');
      }
      tx.update(userRef, {
        canUseStudentMode: enabled,
        updatedAt: nowIso
      });
    });
    // Mirror custom claim purely as secondary metadata (Firestore `users/{uid}.canUseStudentMode` remains authoritative)
    const existingClaims = fbUser.customClaims || {};
    await auth.setCustomUserClaims(fbUser.uid, { ...existingClaims, dualMode: enabled });
    console.log(`[OK] Updated dual-mode for ${normalizedEmail} (uid=${fbUser.uid}) -> ${enabled ? 'on' : 'off'}`);
    return { ok: true, uid: fbUser.uid, canUseStudentMode: enabled };
  }

  if (args.suspend) {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) throw new Error('User profile missing during transaction.');
      tx.update(userRef, {
        accountStatus: 'suspended',
        sessionsRevokedAtMs: nowMs,
        updatedAt: nowIso
      });
      tx.set(
        db.doc(`users/${fbUser.uid}/chatSignals/inbox`),
        { lastAuthEventAtMs: nowMs },
        { merge: true }
      );
    });
    await auth.updateUser(fbUser.uid, { disabled: true });
    await auth.revokeRefreshTokens(fbUser.uid);
    console.log(`[OK] Suspended ${normalizedEmail} (uid=${fbUser.uid}) and revoked all sessions.`);
    return { ok: true, uid: fbUser.uid, accountStatus: 'suspended' };
  }

  if (args.unsuspend) {
    await auth.updateUser(fbUser.uid, { disabled: false });
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) throw new Error('User profile missing during transaction.');
      tx.update(userRef, {
        accountStatus: 'active',
        updatedAt: nowIso
      });
    });
    console.log(`[OK] Reactivated ${normalizedEmail} (uid=${fbUser.uid}).`);
    return { ok: true, uid: fbUser.uid, accountStatus: 'active' };
  }

  if (args.revokeSessions) {
    await auth.revokeRefreshTokens(fbUser.uid);
    const batch = db.batch();
    batch.update(userRef, {
      sessionsRevokedAtMs: nowMs,
      updatedAt: nowIso
    });
    batch.set(
      db.doc(`users/${fbUser.uid}/chatSignals/inbox`),
      { lastAuthEventAtMs: nowMs },
      { merge: true }
    );
    await batch.commit();
    console.log(`[OK] Revoked all sessions for ${normalizedEmail} (uid=${fbUser.uid}).`);
    return { ok: true, uid: fbUser.uid, revoked: true };
  }

  return { ok: false };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('cloud-admin-provision.mjs')) {
  runAdminProvisionCli(process.argv.slice(2))
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[ERROR]', err?.message || err);
      process.exit(1);
    });
}
