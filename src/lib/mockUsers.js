import { IS_PUBLIC_SHOWCASE } from './demoMode.js';

/**
 * Seeded mock accounts for UNIMART
 */

export const SEEDED_USERS = IS_PUBLIC_SHOWCASE
  ? [
      {
        id: 'admin_1',
        email: 'admin.demo@chitkara.edu.in',
        password: 'Unimart@123',
        name: 'Campus Admin',
        studentId: 'DEMO-ADMIN',
        role: 'admin'
      },
      {
        id: 'student_a',
        email: 'student.a.demo@chitkara.edu.in',
        password: 'student123',
        name: 'Demo Student A',
        studentId: '00000001',
        department: 'Computer Science & Engineering',
        role: 'student'
      },
      {
        id: 'student_b',
        email: 'student.b.demo@chitkara.edu.in',
        password: 'student123',
        name: 'Demo Student B',
        studentId: '00000002',
        department: 'Mathematics',
        role: 'student'
      }
    ]
  : [
      {
        id: 'admin_1',
        email: 'admin@chitkara.edu.in',
        password: 'Unimart@123',
        name: 'Campus Admin',
        studentId: 'ADMIN-001',
        role: 'admin'
      },
      {
        id: 'student_a',
        email: 'satkar0696.becse25@chitkara.edu.in',
        password: 'student123',
        name: 'Satkar Singh',
        studentId: '2110990696',
        department: 'Computer Science & Engineering',
        role: 'student'
      },
      {
        id: 'student_b',
        email: 'priya.k@chitkara.edu.in',
        password: 'student123',
        name: 'Priya K.',
        studentId: '2110990697',
        department: 'Mathematics',
        role: 'student'
      }
    ];

const RESET_PASSWORDS = new Map();

export function findUserByCredentials(email, password) {
  const normalizedEmail = (email || '').trim().toLowerCase();
  const inMemory = SEEDED_USERS.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (inMemory) {
    const expected = RESET_PASSWORDS.has(normalizedEmail)
      ? RESET_PASSWORDS.get(normalizedEmail)
      : inMemory.password;
    return expected === password ? inMemory : undefined;
  }
  const dbMatch = findUserByEmail(normalizedEmail);
  if (dbMatch) {
    const expected = RESET_PASSWORDS.has(normalizedEmail)
      ? RESET_PASSWORDS.get(normalizedEmail)
      : dbMatch.password_hash;
    return expected === password ? dbMatch : undefined;
  }
  return undefined;
}

/**
 * Look up a user by email across seeded accounts and local demo registrations.
 */
export function findUserByEmail(email) {
  const normalizedEmail = (email || '').trim().toLowerCase();
  const seeded = SEEDED_USERS.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (seeded) return seeded;
  try {
    const raw = localStorage.getItem('unimart_db_users_v6');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.find((u) => u?.email?.toLowerCase() === normalizedEmail);
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return undefined;
}

/**
 * Reset a user's password for current browser verification.
 * Returns true if the user exists, false otherwise.
 */
export function resetUserPassword(email, newPassword) {
  const normalizedEmail = (email || '').trim().toLowerCase();
  const user = findUserByEmail(normalizedEmail);
  if (!user) return false;
  RESET_PASSWORDS.set(normalizedEmail, newPassword);
  const inMem = SEEDED_USERS.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (inMem) {
    inMem.password = newPassword;
  }
  return true;
}

export function registerNewStudent({ id, name, email, studentId, password }) {
  const newStudent = {
    id: id || `student_${Date.now()}`,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    studentId: studentId.trim(),
    password,
    role: 'student' // Registration must default to student; no role selection allowed
  };
  SEEDED_USERS.push(newStudent);
  return newStudent;
}
