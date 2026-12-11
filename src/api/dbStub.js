export const DB_VERSION = 'v6';

export const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export function getTable() {
  return null;
}

export function setTable() {
  return false;
}

export function resetDatabase() {
  return false;
}

export function clearPreviousDbVersions() {
  return false;
}

export function initDatabase() {
  return false;
}

const db = {
  DB_VERSION,
  delay,
  getTable,
  setTable,
  resetDatabase,
  clearPreviousDbVersions,
  initDatabase
};

export default db;
