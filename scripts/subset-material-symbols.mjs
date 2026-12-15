import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { SVGIcons2SVGFontStream } from 'svgicons2svgfont';
import svg2ttf from 'svg2ttf';
import ttf2woff2 from 'ttf2woff2';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SRC_DIR = path.join(ROOT, 'src');
const PKG_DIR = path.join(ROOT, 'node_modules', 'material-symbols');
const SOURCE_WOFF2 = path.join(PKG_DIR, 'material-symbols-outlined.woff2');
const SOURCE_CSS = path.join(PKG_DIR, 'outlined.css');
const SOURCE_LICENSE = path.join(PKG_DIR, 'LICENSE');
const DTS_PATH = path.join(PKG_DIR, 'index.d.ts');
const ICONIFY_JSON = path.join(ROOT, 'node_modules', '@iconify-json', 'material-symbols', 'icons.json');

const OUT_DIR = path.join(SRC_DIR, 'assets', 'fonts');
const OUT_WOFF2 = path.join(OUT_DIR, 'material-symbols-outlined-subset.woff2');
const OUT_CSS = path.join(OUT_DIR, 'material-symbols-outlined.css');
const OUT_LICENSE = path.join(OUT_DIR, 'LICENSE.material-symbols.txt');
const OUT_MANIFEST = path.join(OUT_DIR, 'icons-manifest.json');

// Map legacy Material Icon names (e.g., favorite_border) to Material Symbols equivalents
const ICON_ALIASES = {
  favorite_border: 'favorite-outline',
  favorite: 'favorite',
  error_outline: 'error-outline'
};

function walkSourceFiles(dir, collected = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, collected);
    } else if (/\.(js|jsx|css)$/i.test(entry.name)) {
      collected.push(fullPath);
    }
  }
  return collected;
}

function loadOfficialSymbolNames() {
  const dts = fs.readFileSync(DTS_PATH, 'utf8');
  const set = new Set(Object.keys(ICON_ALIASES));
  for (const match of dts.matchAll(/"([a-z0-9_]+)"/g)) {
    set.add(match[1]);
  }
  return set;
}

function collectUsedIcons(officialSymbols) {
  const used = new Set();
  const files = walkSourceFiles(SRC_DIR);

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');

    for (const match of content.matchAll(/['"]([a-z][a-z0-9_]{1,40})['"]/g)) {
      if (officialSymbols.has(match[1])) {
        used.add(match[1]);
      }
    }

    for (const match of content.matchAll(/material-symbols-outlined[^>]*>\s*([a-z0-9_]+)\s*</g)) {
      if (officialSymbols.has(match[1])) {
        used.add(match[1]);
      }
    }
  }

  return [...used].sort();
}

function resolveIconifyBody(iconifyData, ligatureName) {
  const hyphenName = ligatureName.replace(/_/g, '-');
  const explicit = ICON_ALIASES[ligatureName];
  const candidates = [
    ...(explicit ? [explicit] : []),
    `${hyphenName}-outline`,
    hyphenName
  ];

  for (const cand of candidates) {
    if (iconifyData.icons[cand]?.body) {
      return iconifyData.icons[cand].body;
    }
    const alias = iconifyData.aliases?.[cand];
    if (alias?.parent && iconifyData.icons[alias.parent]?.body) {
      return iconifyData.icons[alias.parent].body;
    }
  }
  return null;
}

function buildSvgFont(glyphDefs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const fontStream = new SVGIcons2SVGFontStream({
      fontName: 'Material Symbols Outlined',
      fontHeight: 1000,
      descent: 150,
      normalize: true,
      log: () => {}
    });

    fontStream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    fontStream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    fontStream.on('error', reject);

    for (const { ligature, body } of glyphDefs) {
      const svgMarkup =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">${body}</svg>`;
      const stream = Readable.from([svgMarkup]);
      stream.metadata = {
        name: ligature,
        unicode: [ligature]
      };
      fontStream.write(stream);
    }

    fontStream.end();
  });
}

async function run() {
  if (!fs.existsSync(ICONIFY_JSON)) {
    throw new Error(`Missing @iconify-json/material-symbols at ${ICONIFY_JSON}`);
  }

  const officialSymbols = loadOfficialSymbolNames();
  const candidateIcons = collectUsedIcons(officialSymbols);
  const iconifyData = JSON.parse(fs.readFileSync(ICONIFY_JSON, 'utf8'));

  const glyphDefs = [];
  const skippedTokens = [];
  for (const ligature of candidateIcons) {
    const body = resolveIconifyBody(iconifyData, ligature);
    if (body) {
      glyphDefs.push({ ligature, body });
    } else {
      skippedTokens.push(ligature);
    }
  }

  if (glyphDefs.length === 0) {
    throw new Error('Zero Material Symbols icons resolved from Iconify dataset.');
  }

  const svgFont = await buildSvgFont(glyphDefs);
  const ttf = svg2ttf(svgFont, {});
  const woff2Buffer = Buffer.from(ttf2woff2(ttf.buffer));

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_WOFF2, woff2Buffer);

  const origCss = fs.readFileSync(SOURCE_CSS, 'utf8');
  const rewrittenCss =
    '/* Auto-generated subset of Material Symbols Outlined via npm run build:icons */\n' +
    origCss
      .replace('./material-symbols-outlined.woff2', './material-symbols-outlined-subset.woff2')
      .replace('font-weight: 100 700;', 'font-weight: 400;');
  fs.writeFileSync(OUT_CSS, rewrittenCss, 'utf8');

  if (fs.existsSync(SOURCE_LICENSE)) {
    fs.copyFileSync(SOURCE_LICENSE, OUT_LICENSE);
  }

  const originalBytes = fs.existsSync(SOURCE_WOFF2) ? fs.statSync(SOURCE_WOFF2).size : 4029180;
  fs.writeFileSync(
    OUT_MANIFEST,
    JSON.stringify(
      {
        sourceFontBytes: originalBytes,
        subsetFontBytes: woff2Buffer.length,
        reductionPercent: Number((((originalBytes - woff2Buffer.length) / originalBytes) * 100).toFixed(2)),
        iconCount: glyphDefs.length,
        skippedNonIconIdentifiers: skippedTokens,
        icons: glyphDefs.map((g) => g.ligature)
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  console.log(
    `[build:icons] Generated subsetted ligature WOFF2 (${glyphDefs.length} icons): ` +
      `${originalBytes.toLocaleString()} B -> ${woff2Buffer.length.toLocaleString()} B ` +
      `(${(((originalBytes - woff2Buffer.length) / originalBytes) * 100).toFixed(2)}% smaller)`
  );
  if (skippedTokens.length > 0) {
    console.log(`[build:icons] Skipped unmatched tokens: ${skippedTokens.join(', ')}`);
  }
}

run().catch((err) => {
  console.error('[build:icons] Failed:', err);
  process.exit(1);
});
