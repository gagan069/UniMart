/**
 * HTML5 Canvas Image Compression Utility for UNIMART
 * Resizes images to max 1200px on the longest dimension and compresses to JPEG ~0.75 quality.
 * Easily handles standard smartphone photos (3MB - 12MB) and converts them to crisp ~100-250KB images.
 */

export const MAX_UPLOAD_SIZE_BYTES = 15 * 1024 * 1024;
export const HEIC_GUIDANCE_MESSAGE =
  'HEIC/HEIF photos from iPhone are not supported yet. Please upload a JPG, PNG, or WebP photo (on iPhone: Settings -> Camera -> Formats -> Most Compatible).';

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
]);

const HEIC_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence'
]);

const HEIC_FTYP_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);

export function createHeicUnsupportedError() {
  const err = new Error(HEIC_GUIDANCE_MESSAGE);
  err.code = 'UNSUPPORTED_HEIC_FORMAT';
  return err;
}

export async function isHeicOrHeifFile(file) {
  if (!file) return false;
  const name = String(file.name || '').trim();
  const mime = String(file.type || '').trim().toLowerCase();
  if (HEIC_MIME_TYPES.has(mime) || /\.(heic|heif)$/i.test(name)) {
    return true;
  }
  if (typeof file.slice === 'function' && (file.size === undefined || file.size >= 12)) {
    try {
      const headerBuffer = await file.slice(0, 16).arrayBuffer();
      const bytes = new Uint8Array(headerBuffer);
      if (bytes.length >= 12) {
        const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
        const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
        if (boxType === 'ftyp' && HEIC_FTYP_BRANDS.has(brand)) {
          return true;
        }
      }
    } catch {
      // Ignore header probe read failures and fall through to MIME checks
    }
  }
  return false;
}

export async function compressImage(file, maxDimension = 1200, quality = 0.75) {
  if (await isHeicOrHeifFile(file)) {
    throw createHeicUnsupportedError();
  }
  return new Promise((resolve, reject) => {
    if (!file || !file.type || !file.type.startsWith('image/')) {
      return reject(new Error(`"${file?.name || 'File'}" is not a valid image.`));
    }
    if (!ALLOWED_MIME_TYPES.has(file.type.toLowerCase())) {
      return reject(new Error(`"${file.name}" uses an unsupported image format. Use JPG, PNG, or WebP.`));
    }
    if (typeof file.size === 'number' && file.size > MAX_UPLOAD_SIZE_BYTES) {
      return reject(new Error(`"${file.name}" exceeds the 15 MB size limit.`));
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read "${file.name}".`));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => reject(new Error(`Failed to load "${file.name}".`));
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxDimension || height > maxDimension) {
            if (width > height) {
              height = Math.round((height * maxDimension) / width);
              width = maxDimension;
            } else {
              width = Math.round((width * maxDimension) / height);
              height = maxDimension;
            }
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;

          const ctx = canvas.getContext('2d');
          if (!ctx) {
            return resolve(e.target.result);
          }

          // Fill white background so transparent PNGs do not turn black when compressed to JPEG
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);

          ctx.drawImage(img, 0, 0, width, height);
          let currentQuality = quality;
          let compressedDataUrl = canvas.toDataURL('image/jpeg', currentQuality);
          // Stay well below the backend 1.5 MB per-photo decoded limit
          const estimateBytes = (dataUrl) => {
            const commaIdx = dataUrl.indexOf(',');
            const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
            return Math.floor((base64.length * 3) / 4);
          };
          while (estimateBytes(compressedDataUrl) > 1_100_000 && currentQuality > 0.35) {
            currentQuality = Math.max(0.35, Number((currentQuality - 0.15).toFixed(2)));
            compressedDataUrl = canvas.toDataURL('image/jpeg', currentQuality);
          }
          if (estimateBytes(compressedDataUrl) > 1_450_000) {
            return reject(new Error(`"${file.name}" remains larger than 1.5 MB after compression. Choose a smaller image.`));
          }
          resolve(compressedDataUrl);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(`Failed to process "${file.name}".`));
        }
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}
