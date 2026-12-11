/**
 * UniMart Cloud Mode — Validated Image Signature Inspector & Thumbnail Generator
 *
 * Isolated strictly to the `api/media.js` serverless function so `api/index.js` remains ultra-lightweight.
 * Uses binary magic-byte checks BEFORE pixel decoding (blocking SVG, HTML, XML, GIF, and spoofed files)
 * and `sharp` (precompiled Linux/Windows libvips) for safe dimension enforcement and 600px JPEG thumbnails.
 */

import sharp from 'sharp';
import { ApiError } from './httpUtils.js';
import { MAX_DECODED_PHOTO_BYTES } from './config.js';

export const MAX_IMAGE_DIMENSION = 8000;
export const MAX_DECODED_PIXELS = 25_000_000;
export const THUMBNAIL_MAX_DIMENSION = 600;
export const HEIC_GUIDANCE_MESSAGE =
  'HEIC/HEIF photos from iPhone are not supported yet. Please upload a JPG, PNG, or WebP photo (on iPhone: Settings -> Camera -> Formats -> Most Compatible).';

const HEIC_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence'
]);

const HEIC_FTYP_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);

export function isHeicMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  const boxType = buf.subarray(4, 8).toString('ascii');
  const brand = buf.subarray(8, 12).toString('ascii');
  return boxType === 'ftyp' && HEIC_FTYP_BRANDS.has(brand);
}

export function detectMimeFromMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return null;
  }

  // Explicitly reject text/XML/SVG/HTML disguised as images
  const asciiPrefix = buf.subarray(0, Math.min(buf.length, 96)).toString('ascii').trim().toLowerCase();
  if (
    asciiPrefix.startsWith('<svg') ||
    asciiPrefix.startsWith('<?xml') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<!doctype') ||
    asciiPrefix.startsWith('<script')
  ) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

export function decodeDataUrlPayload(rawDataUrl) {
  if (typeof rawDataUrl !== 'string' || !rawDataUrl.trim()) {
    throw ApiError.badRequest('INVALID_IMAGE', 'Image payload is empty.');
  }
  let base64Part = rawDataUrl.trim();
  let declaredMime = null;

  if (base64Part.startsWith('data:')) {
    const commaIdx = base64Part.indexOf(',');
    if (commaIdx <= 0) {
      throw ApiError.badRequest('INVALID_IMAGE', 'Malformed data URI image payload.');
    }
    const header = base64Part.slice(5, commaIdx).toLowerCase();
    if (!header.endsWith(';base64')) {
      throw ApiError.badRequest('INVALID_IMAGE', 'Only base64-encoded image payloads are supported.');
    }
    declaredMime = header.slice(0, -';base64'.length).trim();
    if (HEIC_MIME_TYPES.has(declaredMime)) {
      throw ApiError.badRequest('UNSUPPORTED_HEIC_FORMAT', HEIC_GUIDANCE_MESSAGE);
    }
    if (declaredMime === 'image/svg+xml' || declaredMime === 'text/html') {
      throw ApiError.badRequest('UNSUPPORTED_IMAGE_FORMAT', 'SVG and HTML files are not permitted as product photos.');
    }
    base64Part = base64Part.slice(commaIdx + 1).trim();
  }

  const maxEncodedChars = Math.ceil(MAX_DECODED_PHOTO_BYTES / 3) * 4 + 64;
  if (!base64Part) {
    throw ApiError.badRequest('INVALID_IMAGE', 'Image payload is empty.');
  }
  if (base64Part.length > maxEncodedChars) {
    throw ApiError.payloadTooLarge(
      `Decoded image exceeds maximum allowed size of ${MAX_DECODED_PHOTO_BYTES} bytes.`
    );
  }
  // Reject non-base64 characters strictly
  if (!/^[A-Za-z0-9+/\r\n]+=*$/.test(base64Part)) {
    throw ApiError.badRequest('INVALID_IMAGE', 'Image payload is not valid base64 data.');
  }

  const buffer = Buffer.from(base64Part, 'base64');
  return { buffer, declaredMime };
}

export async function validateAndProcessProductImage(rawBuffer, declaredMime = null) {
  const bytes = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  if (bytes.length === 0) {
    throw ApiError.badRequest('INVALID_IMAGE', 'Uploaded image is empty.');
  }
  if (bytes.length > MAX_DECODED_PHOTO_BYTES) {
    throw ApiError.payloadTooLarge(
      `Image exceeds maximum allowed size of ${MAX_DECODED_PHOTO_BYTES} bytes.`
    );
  }

  const normalizedDeclared = declaredMime
    ? declaredMime.split(';', 2)[0].trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')
    : null;
  if (normalizedDeclared && HEIC_MIME_TYPES.has(normalizedDeclared)) {
    throw ApiError.badRequest('UNSUPPORTED_HEIC_FORMAT', HEIC_GUIDANCE_MESSAGE);
  }
  if (normalizedDeclared === 'image/svg+xml' || normalizedDeclared === 'text/html') {
    throw ApiError.badRequest('UNSUPPORTED_IMAGE_FORMAT', 'SVG and HTML files are not permitted as product photos.');
  }
  if (isHeicMagicBytes(bytes)) {
    throw ApiError.badRequest('UNSUPPORTED_HEIC_FORMAT', HEIC_GUIDANCE_MESSAGE);
  }

  const detectedMime = detectMimeFromMagicBytes(bytes);
  if (!detectedMime) {
    throw ApiError.badRequest(
      'UNSUPPORTED_IMAGE_FORMAT',
      'Unsupported or corrupt image signature. Upload JPEG, PNG, or WebP.'
    );
  }

  if (normalizedDeclared && normalizedDeclared !== 'application/octet-stream' && normalizedDeclared !== detectedMime) {
    throw ApiError.badRequest('INVALID_IMAGE', 'Image content does not match declared MIME type.');
  }

  const expectedSharpFormat = detectedMime === 'image/png'
    ? 'png'
    : detectedMime === 'image/webp'
    ? 'webp'
    : 'jpeg';
  const extension = expectedSharpFormat === 'png' ? 'png' : expectedSharpFormat === 'webp' ? 'webp' : 'jpg';

  let metadata;
  try {
    metadata = await sharp(bytes, { limitInputPixels: MAX_DECODED_PIXELS, failOn: 'error' }).metadata();
  } catch {
    throw ApiError.badRequest('INVALID_IMAGE', 'Image is corrupt, truncated, or exceeds pixel safety limits.');
  }

  if (!metadata || metadata.format !== expectedSharpFormat) {
    throw ApiError.badRequest('UNSUPPORTED_IMAGE_FORMAT', 'Unsupported or mismatched raster image format.');
  }

  const width = Number(metadata.width || 0);
  const height = Number(metadata.height || 0);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_DECODED_PIXELS
  ) {
    throw ApiError.badRequest(
      'INVALID_IMAGE',
      `Image dimensions exceed safe limits (${MAX_IMAGE_DIMENSION}px / ${MAX_DECODED_PIXELS} pixels max).`
    );
  }

  // Decode and render bounded JPEG thumbnail (verifies full pixel stream integrity too!)
  let thumbnailBytes;
  try {
    thumbnailBytes = await sharp(bytes, { limitInputPixels: MAX_DECODED_PIXELS, failOn: 'error' })
      .rotate()
      .resize({
        width: THUMBNAIL_MAX_DIMENSION,
        height: THUMBNAIL_MAX_DIMENSION,
        fit: 'inside',
        withoutEnlargement: true
      })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 78, mozjpeg: false })
      .toBuffer();
  } catch {
    throw ApiError.badRequest('INVALID_IMAGE', 'Failed to decode uploaded image safely.');
  }

  return {
    bytes,
    mimeType: detectedMime,
    extension,
    width,
    height,
    thumbnailBytes
  };
}
