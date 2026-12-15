/**
 * UniMart Cloud Mode — HTTP Error Model, Cookie Helpers, Bounded Body Reader & Exact/Pattern Router
 *
 * Mirrors the exact routing precedence and error JSON shape of Java's ApiRouter.java / JsonUtil.java.
 */

export class ApiError extends Error {
  constructor(statusCode, code, message, { error, headers = {}, extra = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code || 'API_ERROR';
    this.error = error || defaultHttpErrorLabel(statusCode);
    this.headers = headers;
    this.extra = extra;
  }

  static badRequest(code, message, extra = null) {
    return new ApiError(400, code, message, { extra });
  }

  static unauthorized(code, message, extra = null) {
    return new ApiError(401, code, message, { extra });
  }

  static forbidden(code, message, extra = null) {
    return new ApiError(403, code, message, { extra });
  }

  static notFound(code, message) {
    return new ApiError(404, code, message);
  }

  static conflict(code, message, extra = null) {
    return new ApiError(409, code, message, { extra });
  }

  static payloadTooLarge(message = 'Request body exceeds maximum allowed size.') {
    return new ApiError(413, 'PAYLOAD_TOO_LARGE', message);
  }

  static unsupportedMediaType(message = 'Content-Type must be application/json.') {
    return new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', message);
  }

  static tooManyRequests(message, retryAfterSeconds) {
    const secs = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 1));
    return new ApiError(429, 'RATE_LIMITED', message, {
      headers: { 'Retry-After': String(secs) },
      extra: { retryAfterSeconds: secs }
    });
  }

  static notImplemented(code, message) {
    return new ApiError(501, code, message);
  }

  static serviceUnavailable(code, message) {
    return new ApiError(503, code, message);
  }

  static insufficientStorage(code, message) {
    return new ApiError(507, code, message);
  }
}

function defaultHttpErrorLabel(status) {
  switch (status) {
    case 400: return 'Bad Request';
    case 401: return 'Unauthorized';
    case 403: return 'Forbidden';
    case 404: return 'Not Found';
    case 405: return 'Method Not Allowed';
    case 409: return 'Conflict';
    case 410: return 'Gone';
    case 413: return 'Payload Too Large';
    case 415: return 'Unsupported Media Type';
    case 429: return 'Too Many Requests';
    case 501: return 'Not Implemented';
    case 503: return 'Service Unavailable';
    case 507: return 'Insufficient Storage';
    default: return 'Internal Server Error';
  }
}

export function applyNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (!res.headersSent) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    for (const [key, val] of Object.entries(extraHeaders || {})) {
      if (val !== undefined && val !== null) {
        res.setHeader(key, val);
      }
    }
    res.statusCode = statusCode;
  }
  res.end(JSON.stringify(payload));
}

export function sendBinary(res, statusCode, buffer, headers = {}) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (!res.headersSent) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(bytes.length));
    for (const [key, val] of Object.entries(headers || {})) {
      if (val !== undefined && val !== null) {
        res.setHeader(key, val);
      }
    }
    res.statusCode = statusCode;
  }
  res.end(bytes);
}

export async function readRawBody(req, maxBytes = 2_200_000) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) throw ApiError.payloadTooLarge();
      return req.body;
    }
    if (typeof req.body === 'string') {
      const buf = Buffer.from(req.body, 'utf8');
      if (buf.length > maxBytes) throw ApiError.payloadTooLarge();
      return buf;
    }
    if (typeof req.body === 'object') {
      const buf = Buffer.from(JSON.stringify(req.body), 'utf8');
      if (buf.length > maxBytes) throw ApiError.payloadTooLarge();
      return buf;
    }
  }

  const contentLength = Number(req.headers?.['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw ApiError.payloadTooLarge();
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        reject(ApiError.payloadTooLarge());
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function appendSetCookie(res, cookieValue) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', [cookieValue]);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieValue]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieValue]);
  }
}

export function setSessionCookie(res, cookieName, value, maxAgeSeconds, secure) {
  const parts = [
    `${cookieName}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
  ];
  if (secure) {
    parts.push('Secure');
  }
  appendSetCookie(res, parts.join('; '));
}

export function clearSessionCookie(res, cookieName, secure) {
  const parts = [
    `${cookieName}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
  ];
  if (secure) {
    parts.push('Secure');
  }
  appendSetCookie(res, parts.join('; '));
}

export function readCookie(req, cookieName) {
  const header = req.headers?.cookie;
  if (!header || typeof header !== 'string') return null;
  const pairs = header.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx < 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key === cookieName) {
      const rawVal = pair.slice(eqIdx + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
  }
  return null;
}

export function extractClientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  const realIp = req.headers?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export async function readJsonBody(req, maxBytes = 64 * 1024, { allowEmpty = false } = {}) {
  // Vercel Node functions may pre-parse req.body; inspect size safely
  if (req.body !== undefined) {
    if (req.body === null || req.body === '') {
      if (allowEmpty) return {};
      throw ApiError.badRequest('INVALID_JSON', 'Request body must be a valid JSON object.');
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) {
        throw ApiError.payloadTooLarge();
      }
      const text = req.body.toString('utf8').trim();
      if (!text) {
        if (allowEmpty) return {};
        throw ApiError.badRequest('INVALID_JSON', 'Request body cannot be empty.');
      }
      return parseStrictJsonObject(text);
    }
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        throw ApiError.payloadTooLarge();
      }
      const trimmed = req.body.trim();
      if (!trimmed) {
        if (allowEmpty) return {};
        throw ApiError.badRequest('INVALID_JSON', 'Request body cannot be empty.');
      }
      return parseStrictJsonObject(trimmed);
    }
    if (typeof req.body === 'object' && !Array.isArray(req.body)) {
      const serialized = JSON.stringify(req.body);
      if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw ApiError.payloadTooLarge();
      }
      return req.body;
    }
    throw ApiError.badRequest('INVALID_JSON', 'Request body must be a JSON object.');
  }

  const contentLength = Number(req.headers?.['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw ApiError.payloadTooLarge();
  }

  const rawText = await new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        reject(ApiError.payloadTooLarge());
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });

  const trimmed = rawText.trim();
  if (!trimmed) {
    if (allowEmpty) return {};
    throw ApiError.badRequest('INVALID_JSON', 'Request body cannot be empty.');
  }
  return parseStrictJsonObject(trimmed);
}

function parseStrictJsonObject(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw ApiError.badRequest('INVALID_JSON', 'Malformed JSON request body.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw ApiError.badRequest('INVALID_JSON', 'Request body must be a JSON object.');
  }
  return parsed;
}

export function normalizePathname(rawPath) {
  if (!rawPath || !String(rawPath).trim()) return '/';
  const s = String(rawPath).trim();
  if (s.length > 1 && s.endsWith('/')) {
    return s.slice(0, -1);
  }
  return s;
}

export function parseIncomingRequestUrl(req) {
  const host = req.headers?.host || 'localhost';
  const proto = 'http';
  const parsed = new URL(req.url || '/', `${proto}://${host}`);

  // When routed via Vercel rewrite `/api/(.*)` -> `/api?__path=$1`,
  // restore the exact canonical `/api/...` pathname and strip `__path` from caller query params.
  const query = new URLSearchParams(parsed.searchParams);
  let pathname = parsed.pathname;

  if (query.has('__path')) {
    const rawRel = query.get('__path') || '';
    query.delete('__path');
    const cleanRel = rawRel.replace(/^\/+/, '');
    pathname = cleanRel ? `/api/${cleanRel}` : '/api';
  }

  return {
    pathname: normalizePathname(pathname),
    searchParams: query
  };
}

function splitSegments(normalizedPath) {
  if (normalizedPath === '/') return [];
  return normalizedPath.replace(/^\/+/, '').split('/');
}

export class CloudRouter {
  constructor() {
    this.exactRoutes = new Map();
    this.patternRoutes = [];
  }

  register(method, pathTemplate, handler) {
    const m = String(method).trim().toUpperCase();
    const p = normalizePathname(pathTemplate);
    if (p.includes('{')) {
      let existing = this.patternRoutes.find((r) => r.template === p);
      if (!existing) {
        existing = {
          template: p,
          segments: splitSegments(p),
          methods: new Map()
        };
        this.patternRoutes.push(existing);
      }
      existing.methods.set(m, handler);
    } else {
      if (!this.exactRoutes.has(p)) {
        this.exactRoutes.set(p, new Map());
      }
      this.exactRoutes.get(p).set(m, handler);
    }
    return this;
  }

  match(pathname) {
    const exact = this.exactRoutes.get(pathname);
    if (exact) {
      return { methods: exact, params: {} };
    }
    const actualSegs = splitSegments(pathname);
    for (const candidate of this.patternRoutes) {
      if (candidate.segments.length !== actualSegs.length) continue;
      const params = {};
      let matched = true;
      for (let i = 0; i < candidate.segments.length; i += 1) {
        const pat = candidate.segments[i];
        const act = actualSegs[i];
        if (pat.startsWith('{') && pat.endsWith('}') && pat.length > 2) {
          if (!act) {
            matched = false;
            break;
          }
          try {
            params[pat.slice(1, -1)] = decodeURIComponent(act);
          } catch {
            matched = false;
            break;
          }
        } else if (pat !== act) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return { methods: candidate.methods, params };
      }
    }
    return null;
  }

  async handle(req, res) {
    const method = String(req.method || 'GET').trim().toUpperCase();
    const { pathname, searchParams } = parseIncomingRequestUrl(req);

    try {
      const matched = this.match(pathname);
      if (!matched) {
        sendJson(res, 404, {
          error: 'Not Found',
          code: 'NOT_FOUND',
          message: 'API endpoint not found',
          path: pathname
        });
        return;
      }

      if (method === 'OPTIONS') {
        const allow = Array.from(matched.methods.keys()).join(', ');
        res.setHeader('Allow', allow);
        res.statusCode = 204;
        res.end();
        return;
      }

      const handler = matched.methods.get(method);
      if (!handler) {
        const allow = Array.from(matched.methods.keys()).join(', ');
        sendJson(
          res,
          405,
          {
            error: 'Method Not Allowed',
            code: 'METHOD_NOT_ALLOWED',
            message: `HTTP method ${method} is not supported for ${pathname}`
          },
          { Allow: allow }
        );
        return;
      }

      await handler({ req, res, pathname, searchParams, params: matched.params });
    } catch (err) {
      if (err instanceof ApiError) {
        const body = {
          error: err.error,
          code: err.code,
          message: err.message,
          ...(err.extra || {})
        };
        sendJson(res, err.statusCode, body, err.headers);
        return;
      }
      console.error(`[CLOUD HTTP] Unhandled error on ${method} ${pathname}:`, err?.code || err?.name || 'Error');
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: 'Internal Server Error',
          code: 'INTERNAL_ERROR',
          message: 'An unexpected internal server error occurred.'
        });
      }
    }
  }
}
