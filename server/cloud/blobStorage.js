/**
 * UniMart Cloud Mode — Private Blob Storage Adapter
 *
 * Drivers:
 *   1. 'vercel-blob': Genuine Private Vercel Blob Hobby store (`access: 'private'`)
 *      when BLOB_READ_WRITE_TOKEN is configured.
 *   2. 'local-test-adapter': Explicitly opt-in filesystem test adapter ONLY when
 *      UNIMART_CLOUD_LOCAL_BLOB_DIR is configured for deterministic emulator/CI tests.
 *      NEVER falls back silently to ephemeral serverless /tmp in production.
 *   3. 'unconfigured': Rejects storage operations cleanly with 503 BLOB_STORAGE_UNCONFIGURED.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import * as vercelBlob from '@vercel/blob';
import { ApiError } from './httpUtils.js';

let lastVerifiedMeta = {
  driver: null,
  verifiedAt: null
};

export function validateStorageKey(storageKey) {
  const key = String(storageKey || '').trim();
  if (!key || key.length > 240) {
    throw ApiError.badRequest('INVALID_STORAGE_KEY', 'Invalid media storage key.');
  }
  if (
    key.includes('\0') ||
    key.includes('\\') ||
    key.includes('..') ||
    key.startsWith('/') ||
    key.includes(':')
  ) {
    throw ApiError.badRequest('INVALID_STORAGE_KEY', 'Invalid media storage key.');
  }
  if (!key.startsWith('staged/') && !key.startsWith('listings/') && !key.startsWith('pending/')) {
    throw ApiError.badRequest('INVALID_STORAGE_KEY', 'Unsupported media storage prefix.');
  }
  return key;
}

function buildBlobAuthOptions(config) {
  if (config?.blobToken) {
    return { token: config.blobToken };
  }
  return {};
}

export function resolveBlobDriver(config) {
  if (config?.blobToken || (config?.vercelOidcToken && config?.blobStoreId)) {
    return 'vercel-blob';
  }
  if (config?.localBlobDir && !config?.isVercel) {
    return 'local-test-adapter';
  }
  return 'unconfigured';
}

export function getBlobStorageStatus(config) {
  const driver = resolveBlobDriver(config);
  const authMode = config?.blobToken
    ? 'token'
    : config?.vercelOidcToken && config?.blobStoreId
      ? 'oidc'
      : 'none';
  return {
    configured: driver !== 'unconfigured',
    driver,
    authMode,
    privateAccessOnly: true,
    liveConnectivityVerified: driver === 'vercel-blob' && lastVerifiedMeta.driver === 'vercel-blob' && Boolean(lastVerifiedMeta.verifiedAt),
    verifiedAt: lastVerifiedMeta.driver === driver ? lastVerifiedMeta.verifiedAt : null
  };
}

export function markBlobConnectivityVerified(driver) {
  lastVerifiedMeta = {
    driver,
    verifiedAt: new Date().toISOString()
  };
}

function resolveLocalFilePath(localBlobDir, storageKey) {
  const safeKey = validateStorageKey(storageKey);
  const root = path.resolve(localBlobDir);
  const target = path.resolve(root, safeKey);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw ApiError.badRequest('INVALID_STORAGE_KEY', 'Storage key escapes configured local adapter root.');
  }
  return { root, target, safeKey };
}

export async function putPrivateBlob(storageKey, buffer, contentType, config) {
  const safeKey = validateStorageKey(storageKey);
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const driver = resolveBlobDriver(config);

  if (driver === 'unconfigured') {
    throw ApiError.serviceUnavailable(
      'BLOB_STORAGE_UNCONFIGURED',
      'Private photo storage is not configured on this server.'
    );
  }

  if (driver === 'vercel-blob') {
    const result = await vercelBlob.put(safeKey, bytes, {
      access: 'private',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType,
      ...buildBlobAuthOptions(config)
    });
    markBlobConnectivityVerified('vercel-blob');
    return {
      storageKey: safeKey,
      pathname: result?.pathname || safeKey,
      sizeBytes: bytes.length,
      driver
    };
  }

  // Explicitly configured local test adapter (emulator / CI testing ONLY)
  const { target } = resolveLocalFilePath(config.localBlobDir, safeKey);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
  await fs.writeFile(`${target}.meta.json`, JSON.stringify({ contentType, sizeBytes: bytes.length }), 'utf8');
  return {
    storageKey: safeKey,
    pathname: safeKey,
    sizeBytes: bytes.length,
    driver
  };
}

export async function getPrivateBlob(storageKey, config) {
  const safeKey = validateStorageKey(storageKey);
  const driver = resolveBlobDriver(config);

  if (driver === 'unconfigured') {
    throw ApiError.serviceUnavailable(
      'BLOB_STORAGE_UNCONFIGURED',
      'Private photo storage is not configured on this server.'
    );
  }

  if (driver === 'vercel-blob') {
    try {
      const result = await vercelBlob.get(safeKey, {
        access: 'private',
        ...buildBlobAuthOptions(config)
      });
      if (!result || result.statusCode === 404 || !result.stream) {
        return null;
      }
      const arrayBuf = await new Response(result.stream).arrayBuffer();
      markBlobConnectivityVerified('vercel-blob');
      return {
        buffer: Buffer.from(arrayBuf),
        contentType: result.blob?.contentType || 'application/octet-stream'
      };
    } catch (err) {
      if (err?.status === 404 || /not found/i.test(String(err?.message || ''))) {
        return null;
      }
      throw ApiError.serviceUnavailable('BLOB_STORAGE_UNAVAILABLE', 'Photo storage is temporarily unavailable.');
    }
  }

  const { target } = resolveLocalFilePath(config.localBlobDir, safeKey);
  try {
    const buffer = await fs.readFile(target);
    let contentType = 'application/octet-stream';
    try {
      const meta = JSON.parse(await fs.readFile(`${target}.meta.json`, 'utf8'));
      if (meta?.contentType) contentType = meta.contentType;
    } catch {
      // Meta file optional
    }
    return { buffer, contentType };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return null;
    }
    throw ApiError.serviceUnavailable('BLOB_STORAGE_UNAVAILABLE', 'Photo storage is temporarily unavailable.');
  }
}

export async function deletePrivateBlobs(storageKeys, config) {
  const validKeys = [];
  for (const raw of storageKeys || []) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      validKeys.push(validateStorageKey(raw));
    } catch {
      // Ignore malformed keys during best-effort cleanup
    }
  }
  if (validKeys.length === 0) return 0;

  const driver = resolveBlobDriver(config);
  if (driver === 'unconfigured') {
    return 0;
  }

  if (driver === 'vercel-blob') {
    try {
      await vercelBlob.del(validKeys, { ...buildBlobAuthOptions(config) });
      return validKeys.length;
    } catch {
      return 0;
    }
  }

  let deleted = 0;
  for (const key of validKeys) {
    try {
      const { target } = resolveLocalFilePath(config.localBlobDir, key);
      await fs.unlink(target);
      deleted += 1;
      await fs.unlink(`${target}.meta.json`).catch(() => {});
    } catch {
      // Ignore ENOENT
    }
  }
  return deleted;
}
