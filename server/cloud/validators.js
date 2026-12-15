/**
 * UniMart Cloud Mode — Server-Authoritative Validators
 *
 * Parity with backend/src/main/java/com/unimart/auth/AuthValidator.java.
 */

import { ApiError } from './httpUtils.js';

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

const CHITKARA_EMAIL_RE = /^[a-z0-9][a-z0-9._+-]*@chitkara\.edu\.in$/;
const STUDENT_ID_RE = /^\d{4,15}$/;

const RESERVED_STUDENT_NAMES = new Set([
  'admin',
  'campus admin',
  'administrator',
  'system admin',
  'unimart admin'
]);

const FORBIDDEN_CLIENT_PRIVILEGED_FIELDS = [
  'role',
  'roles',
  'isAdmin',
  'is_admin',
  'canUseStudentMode',
  'can_use_student_mode',
  'accountStatus',
  'account_status',
  'uid',
  'userId',
  'user_id',
  'emailVerified',
  'email_verified',
  'profileComplete',
  'profile_complete'
];

export function assertNoPrivilegedFields(body) {
  if (!body || typeof body !== 'object') return;
  for (const field of FORBIDDEN_CLIENT_PRIVILEGED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined) {
      throw ApiError.badRequest(
        'PRIVILEGED_FIELD_FORBIDDEN',
        `Client requests cannot supply server-controlled field "${field}".`
      );
    }
  }
}

export function normalizeChitkaraEmail(rawEmail) {
  if (typeof rawEmail !== 'string' || !rawEmail.trim()) {
    throw ApiError.badRequest('INVALID_EMAIL', 'College email address is required.');
  }
  const normalized = rawEmail.trim().toLowerCase();
  if (normalized.length > 190 || !CHITKARA_EMAIL_RE.test(normalized)) {
    throw ApiError.forbidden(
      'INVALID_EMAIL_DOMAIN',
      'Only official university accounts ending in @chitkara.edu.in are permitted on UniMart.'
    );
  }
  return normalized;
}

export function validateFullName(rawName, enforceReservedStudentNames = true) {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw ApiError.badRequest('INVALID_NAME', 'Full name is required.');
  }
  const trimmed = rawName.trim().replace(/\s+/g, ' ');
  if (trimmed.length < 2 || trimmed.length > 60) {
    throw ApiError.badRequest('INVALID_NAME', 'Full name must be between 2 and 60 characters.');
  }
  if (enforceReservedStudentNames && RESERVED_STUDENT_NAMES.has(trimmed.toLowerCase())) {
    throw ApiError.badRequest('RESERVED_NAME', 'That display name is reserved for campus administrators.');
  }
  return trimmed;
}

export function validateStudentId(rawStudentId) {
  if (rawStudentId === undefined || rawStudentId === null || !String(rawStudentId).trim()) {
    throw ApiError.badRequest('INVALID_STUDENT_ID', 'Student ID is required.');
  }
  const trimmed = String(rawStudentId).trim();
  if (!STUDENT_ID_RE.test(trimmed)) {
    throw ApiError.badRequest('INVALID_STUDENT_ID', 'Student ID must be 4 to 15 digits (numbers only).');
  }
  return trimmed;
}

export function normalizeOptionalDepartment(rawDepartment) {
  if (rawDepartment === undefined || rawDepartment === null) return null;
  const trimmed = String(rawDepartment).trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  if (trimmed.length > 120) {
    throw ApiError.badRequest('INVALID_DEPARTMENT', 'Department cannot exceed 120 characters.');
  }
  return trimmed;
}

export function toPublicUserMap(userDoc) {
  if (!userDoc) return null;
  const isAdminRole = userDoc.role === 'admin';
  const canUseStudentMode = Boolean(isAdminRole && userDoc.canUseStudentMode);
  return {
    id: String(userDoc.id),
    name: userDoc.name,
    email: userDoc.email,
    student_id: userDoc.studentId ?? null,
    department: userDoc.department ?? null,
    role: isAdminRole ? 'admin' : 'student',
    can_use_student_mode: canUseStudentMode,
    canUseStudentMode,
    account_status: userDoc.accountStatus || 'active',
    email_verified: Boolean(userDoc.emailVerified),
    email_verified_at: userDoc.emailVerifiedAt || null,
    profile_complete: Boolean(userDoc.profileComplete),
    created_at: userDoc.createdAt || null
  };
}
