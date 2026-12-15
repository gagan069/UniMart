/**
 * UniMart Cloud Mode — Singleton Firebase Admin SDK Loader
 *
 * Supports:
 *   1. Production / Preview: FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON or Base64 JSON)
 *   2. Local Emulators: FIREBASE_AUTH_EMULATOR_HOST + FIRESTORE_EMULATOR_HOST + FIREBASE_PROJECT_ID
 *
 * Never reads sibling project directories, never falls back to hardcoded friend credentials,
 * and never logs private keys.
 */

import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { loadCloudConfig } from './config.js';
import { ApiError } from './httpUtils.js';

const APP_NAME = 'unimart-cloud-admin';

function parseServiceAccount(rawValue) {
  if (!rawValue || !String(rawValue).trim()) return null;
  let trimmed = String(rawValue).trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    trimmed = trimmed.slice(1, -1);
  }
  let parsed;
  try {
    parsed = trimmed.startsWith('{')
      ? JSON.parse(trimmed)
      : JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
  } catch {
    throw new ApiError(
      503,
      'CLOUD_CONFIG_INVALID',
      'Server Firebase credentials are malformed.'
    );
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.project_id || !parsed.private_key || !parsed.client_email) {
    throw new ApiError(
      503,
      'CLOUD_CONFIG_INVALID',
      'Server Firebase service account is missing required fields.'
    );
  }
  return {
    ...parsed,
    private_key: String(parsed.private_key).replace(/\\n/g, '\n')
  };
}

let cachedContext = null;

export function getCloudAdmin(customConfig = null) {
  const config = customConfig || loadCloudConfig();
  if (cachedContext && !customConfig) {
    return cachedContext;
  }

  const existing = getApps().find((a) => a.name === APP_NAME);
  let app;

  if (existing) {
    app = getApp(APP_NAME);
  } else if (config.serviceAccountJson) {
    const sa = parseServiceAccount(config.serviceAccountJson);
    app = initializeApp(
      {
        credential: cert(sa),
        projectId: config.projectId || sa.project_id
      },
      APP_NAME
    );
  } else if (config.isEmulator) {
    const projectId = config.projectId || 'demo-unimart-cloud';
    app = initializeApp({ projectId }, APP_NAME);
  } else {
    throw new ApiError(
      503,
      'CLOUD_BACKEND_UNCONFIGURED',
      'Firebase Admin server credentials are not configured.'
    );
  }

  const context = {
    app,
    auth: getAuth(app),
    db: getFirestore(app),
    config
  };

  if (!customConfig) {
    cachedContext = context;
  }
  return context;
}

export function resetCloudAdminCache() {
  cachedContext = null;
}
