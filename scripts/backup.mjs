import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APPROVED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.cloud.example',
  '.env.demo'
]);

const PROHIBITED_PATH_PATTERNS = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.vercel(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)dist(-ssr)?(\/|$)/i,
  /(^|\/)backups(\/|$)/i,
  /(^|\/)credentials(\/|$)/i,
  /(^|\/)uploads(\/|$)/i,
  /(^|\/)emulator-data(\/|$)/i,
  /(^|\/)firestore-export[^/]*(\/|$)/i,
  /\.zip$/i,
  /\.(pem|key|p12|pfx)$/i,
  /\.log$/i,
  /firebase-adminsdk/i,
  /service[-_]?account.*\.json$/i
];

const SECRET_CONTENT_PATTERNS = [
  { name: 'private_key_pem', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'service_account_json', regex: /"type"\s*:\s*"service_account"/ },
  { name: 'vercel_blob_rw_token', regex: /vercel_blob_rw_[A-Za-z0-9_]{12,}/ },
  { name: 'github_pat', regex: /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/ },
  { name: 'vercel_oidc_token', regex: /\bVERCEL_OIDC_TOKEN\s*[:=]\s*['"]?[A-Za-z0-9._-]{24,}/ },
  { name: 'google_oauth_secret', regex: /\bGOCSPX-[A-Za-z0-9_-]{16,}\b/ },
  {
    name: 'firebase_service_account_inline',
    regex: /\bFIREBASE_SERVICE_ACCOUNT_JSON\s*[:=]\s*['"]?(?:eyJ|\{[^}]*"private_key")/
  }
];

const BINARY_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.pdf'
]);

export function isProhibitedBackupPath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.includes('..') || normalized.includes('\0')) {
    return true;
  }
  const baseName = path.posix.basename(normalized).toLowerCase();
  if (baseName.startsWith('.env')) {
    const isApproved =
      APPROVED_ENV_TEMPLATES.has(baseName) || baseName.endsWith('.env.example');
    if (!isApproved) return true;
  }
  return PROHIBITED_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function scanTextForSecrets(text, relPath = '') {
  if (!text) return [];
  const ext = path.posix.extname(String(relPath)).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return [];

  const findings = [];
  for (const rule of SECRET_CONTENT_PATTERNS) {
    if (rule.regex.test(text)) {
      findings.push({ file: relPath, rule: rule.name });
    }
  }
  return findings;
}

/**
 * Reads ZIP Central Directory entries directly in pure Node.js (cross-platform Windows/WSL).
 */
export function listZipEntries(zipBuffer) {
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('Invalid ZIP archive: malformed Central Directory header.');
    }
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const name = zipBuffer.slice(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    entries.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

export function validateZipEntries(entries, { requiredEntries = [] } = {}) {
  const entrySet = new Set();
  const violations = [];

  for (const rawName of entries) {
    const clean = String(rawName || '').replace(/\\/g, '/');
    if (clean.endsWith('/')) continue; // directory entry
    entrySet.add(clean);
    if (isProhibitedBackupPath(clean)) {
      violations.push(clean);
    }
  }

  const missing = requiredEntries.filter((reqPath) => !entrySet.has(reqPath));
  return {
    fileCount: entrySet.size,
    violations,
    missing,
    ok: violations.length === 0 && missing.length === 0
  };
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export async function createSourceBackup({
  repoRoot = process.cwd(),
  outputDir = path.join(repoRoot, 'backups'),
  strictClean = false
} = {}) {
  const statusOut = execFileSync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8'
  }).trim();

  if (statusOut) {
    if (strictClean) {
      throw new Error('Working tree has uncommitted changes; commit or stash before running strict backup.');
    }
    console.warn(
      '[WARN] Working tree has uncommitted changes. The backup will snapshot committed HEAD only (uncommitted edits are excluded).'
    );
  }

  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8'
  }).trim();
  const shortSha = commitSha.slice(0, 7);

  // Inspect committed HEAD tree (mode + path)
  const treeRaw = execFileSync('git', ['ls-tree', '-r', '--full-tree', '-z', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8'
  });

  const treeEntries = treeRaw
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tabIdx = line.indexOf('\t');
      const meta = line.slice(0, tabIdx).split(' ');
      const filePath = line.slice(tabIdx + 1);
      return { mode: meta[0], type: meta[1], path: filePath };
    });

  const prohibitedTracked = [];
  const symlinksFound = [];
  const secretFindings = [];

  for (const entry of treeEntries) {
    if (entry.mode === '120000') {
      symlinksFound.push(entry.path);
      continue;
    }
    if (isProhibitedBackupPath(entry.path)) {
      prohibitedTracked.push(entry.path);
      continue;
    }
    const ext = path.posix.extname(entry.path).toLowerCase();
    if (!BINARY_EXTENSIONS.has(ext)) {
      const content = execFileSync('git', ['show', `HEAD:${entry.path}`], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 15 * 1024 * 1024
      });
      secretFindings.push(...scanTextForSecrets(content, entry.path));
    }
  }

  if (symlinksFound.length > 0) {
    throw new Error(`Backup aborted: symbolic links are not permitted (${symlinksFound.join(', ')}).`);
  }
  if (prohibitedTracked.length > 0) {
    throw new Error(`Backup aborted: prohibited files tracked in HEAD (${prohibitedTracked.join(', ')}).`);
  }
  if (secretFindings.length > 0) {
    const summary = secretFindings.map((f) => `${f.file} [${f.rule}]`).join(', ');
    throw new Error(`Backup aborted: potential secret detected in committed source (${summary}).`);
  }

  await fs.mkdir(outputDir, { recursive: true });
  const archiveName = `UniMart-backup-${formatTimestamp()}-${shortSha}.zip`;
  const archivePath = path.join(outputDir, archiveName);

  try {
    execFileSync('git', ['archive', '--format=zip', `--output=${archivePath}`, 'HEAD'], {
      cwd: repoRoot,
      stdio: 'pipe'
    });

    const zipBuf = await fs.readFile(archivePath);
    const entries = listZipEntries(zipBuf);
    const validation = validateZipEntries(entries, {
      requiredEntries: ['package.json', 'vercel.json', 'index.html', 'firebase/firestore.rules', 'src/main.jsx']
    });

    if (!validation.ok) {
      await fs.rm(archivePath, { force: true });
      throw new Error(
        `Archive validation failed (violations=${JSON.stringify(validation.violations)}, missing=${JSON.stringify(validation.missing)}).`
      );
    }

    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const sizeBytes = zipBuf.length;

    return {
      archiveName,
      archivePath,
      commitSha,
      shortSha,
      fileCount: validation.fileCount,
      sizeBytes,
      sha256,
      dirtyWorkingTree: Boolean(statusOut)
    };
  } catch (err) {
    await fs.rm(archivePath, { force: true }).catch(() => {});
    throw err;
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const strictClean = process.argv.includes('--strict-clean');
  createSourceBackup({ strictClean })
    .then((summary) => {
      console.log('\n=== UniMart Secure Source Backup Summary ===');
      console.log(`  Archive Path   : ${summary.archivePath}`);
      console.log(`  Source Commit  : ${summary.commitSha} (${summary.shortSha})`);
      console.log(`  Included Files : ${summary.fileCount}`);
      console.log(`  Archive Size   : ${(summary.sizeBytes / 1024 / 1024).toFixed(2)} MB (${summary.sizeBytes} bytes)`);
      console.log('  Exclusions     : PASS (0 prohibited paths, 0 symlinks)');
      console.log('  Secret Scan    : PASS (0 heuristic secret matches in committed files)');
      console.log(`  SHA-256        : ${summary.sha256}`);
      console.log('  Note           : Source-only snapshot (excludes .env*, .vercel, node_modules, dist, and Firestore data).\n');
    })
    .catch((err) => {
      console.error(`[BACKUP FAILED] ${err?.message || err}`);
      process.exit(1);
    });
}
