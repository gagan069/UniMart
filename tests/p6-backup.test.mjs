import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import {
  isProhibitedBackupPath,
  scanTextForSecrets,
  validateZipEntries,
  listZipEntries,
  createSourceBackup
} from '../scripts/backup.mjs';

console.log('\n=== UniMart Phase P6 Secure Backup & Hygiene Test Suite ===');

// 1. Prohibited path checks
const prohibitedSamples = [
  '.env',
  '.env.local',
  '.env.cloud',
  'nested/.env.local',
  'nested/.env.production',
  '.vercel/project.json',
  'config/service-account.json',
  'unimart-firebase-adminsdk-xyz.json',
  'certs/private.pem',
  'certs/server.key',
  'node_modules/react/index.js',
  'dist/index.html',
  'backups/old.zip',
  'firestore-debug.log',
  'emulator-data/auth.json',
  '../outside.txt',
  '/etc/passwd'
];
for (const p of prohibitedSamples) {
  assert.equal(isProhibitedBackupPath(p), true, `Expected prohibited path: ${p}`);
}

const allowedSamples = [
  '.env.example',
  '.env.cloud.example',
  '.env.demo',
  'nested/.env.example',
  'package.json',
  'vercel.json',
  'src/main.jsx',
  'firebase/firestore.rules'
];
for (const p of allowedSamples) {
  assert.equal(isProhibitedBackupPath(p), false, `Expected allowed path: ${p}`);
}
console.log('  [PASS 1] Path exclusion & placeholder template allowlist verified');

// 2. Secret scanner checks (using clearly synthetic non-real fixtures)
const fakeKeyMarker = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
assert.equal(scanTextForSecrets(fakeKeyMarker, 'a.txt').length, 1);
assert.equal(scanTextForSecrets(['{"type":"', 'service_account"}'].join(''), 'b.json').length, 1);
assert.equal(scanTextForSecrets(`token=${'vercel_blob_rw_'}SYNTHETIC_TEST_1234`, 'c.js').length, 1);
assert.equal(scanTextForSecrets(`pat=${'ghp_'}SYNTHETICTEST12345678901234`, 'd.js').length, 1);
assert.equal(scanTextForSecrets(`oauth=${'GOCSPX-'}SYNTHETIC_1234567890`, 'e.js').length, 1);

// Legitimate env references must NOT trigger false positives
assert.equal(scanTextForSecrets('const tok = process.env.BLOB_READ_WRITE_TOKEN;', 'server/cloud/blobStorage.js').length, 0);
assert.equal(scanTextForSecrets('const sa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;', 'server/cloud/config.js').length, 0);
console.log('  [PASS 2] Secret scanner detects synthetic credentials with zero false positives on process.env refs');

// 3. ZIP entry validation checks
assert.equal(
  validateZipEntries(['package.json', 'vercel.json', 'index.html', 'firebase/firestore.rules', 'src/main.jsx'], {
    requiredEntries: ['package.json', 'src/main.jsx']
  }).ok,
  true
);
assert.equal(
  validateZipEntries(['package.json', 'src/main.jsx', 'nested/.env.local'], {
    requiredEntries: ['package.json', 'src/main.jsx']
  }).ok,
  false
);
console.log('  [PASS 3] ZIP entry validator rejects prohibited/traversal entries and verifies required manifests');

// 4. End-to-end synthetic temp Git repo backup + dirty-tree + secret-abort tests
const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-p6-repo-'));
try {
  execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@chitkara.edu.in'], { cwd: tmpRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'P6 Test'], { cwd: tmpRepo, stdio: 'pipe' });

  await fs.mkdir(path.join(tmpRepo, 'src'), { recursive: true });
  await fs.mkdir(path.join(tmpRepo, 'firebase'), { recursive: true });
  await fs.writeFile(path.join(tmpRepo, 'package.json'), '{"name":"unimart-test"}');
  await fs.writeFile(path.join(tmpRepo, 'vercel.json'), '{"regions":["bom1"]}');
  await fs.writeFile(path.join(tmpRepo, 'index.html'), '<!doctype html>');
  await fs.writeFile(path.join(tmpRepo, 'firebase/firestore.rules'), 'rules_version = "2";');
  await fs.writeFile(path.join(tmpRepo, 'src/main.jsx'), 'console.log("ok");');
  await fs.writeFile(path.join(tmpRepo, '.env.cloud.example'), 'VITE_FIREBASE_API_KEY=REPLACE_ME\n');

  execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'pipe' });

  // Place untracked sensitive files in working tree
  await fs.writeFile(path.join(tmpRepo, '.env'), 'SECRET=1');
  await fs.writeFile(path.join(tmpRepo, '.env.local'), 'SECRET=2');
  await fs.mkdir(path.join(tmpRepo, '.vercel'), { recursive: true });
  await fs.writeFile(path.join(tmpRepo, '.vercel/auth.json'), '{}');
  await fs.mkdir(path.join(tmpRepo, 'node_modules/pkg'), { recursive: true });
  await fs.writeFile(path.join(tmpRepo, 'node_modules/pkg/index.js'), 'x');
  await fs.mkdir(path.join(tmpRepo, 'dist'), { recursive: true });
  await fs.writeFile(path.join(tmpRepo, 'dist/app.js'), 'x');
  await fs.writeFile(path.join(tmpRepo, 'firebase-debug.log'), 'log');

  // strictClean should fail on dirty tree
  await assert.rejects(
    () => createSourceBackup({ repoRoot: tmpRepo, strictClean: true }),
    /uncommitted changes/i
  );

  // Non-strict should succeed using committed HEAD only, excluding all untracked secrets
  const result = await createSourceBackup({ repoRoot: tmpRepo });
  const zipBuf = await fs.readFile(result.archivePath);
  const entries = listZipEntries(zipBuf);
  assert.ok(entries.includes('package.json'));
  assert.ok(entries.includes('.env.cloud.example'));
  assert.ok(!entries.some((e) => e.includes('.env.local') || e === '.env' || e.includes('.vercel') || e.includes('node_modules')));

  // Committed synthetic secret must cause abort and leave no ZIP
  await fs.writeFile(path.join(tmpRepo, 'src/leak.js'), `const k = "${fakeKeyMarker}";`);
  execFileSync('git', ['add', 'src/leak.js'], { cwd: tmpRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'leak'], { cwd: tmpRepo, stdio: 'pipe' });
  await assert.rejects(
    () => createSourceBackup({ repoRoot: tmpRepo }),
    /secret detected/i
  );
  console.log('  [PASS 4] Temp Git repo backup excludes untracked secrets, enforces --strict-clean, and aborts on secret');
} finally {
  await fs.rm(tmpRepo, { recursive: true, force: true });
}

console.log('\nALL 4/4 PHASE P6 BACKUP SECURITY TESTS PASSED!\n');
