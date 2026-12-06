# UNIMART End-to-End Verification Suites

This directory contains zero-dependency Node.js end-to-end verification suites driven over Chrome DevTools Protocol (`tests/lib/cdp.mjs`). Both Google Chrome and Microsoft Edge are supported without Playwright/Puppeteer installation.

## Prerequisites

- **Node.js 20+** (uses built-in `fetch` and `WebSocket`).
- **Google Chrome** or **Microsoft Edge** installed locally (auto-detected by `resolveBrowserBinary`, or set `CHROME_PATH`).
- Clean production build (`npm run build`) when using `--preview`, or an active dev server (`npm run dev` on `http://127.0.0.1:5173`).

---

## Available Suites

### 1. Core Smoke & Regression Suite (`tests/regression.mjs`)

Fast 31-assertion suite verifying guest browsing, category filters, URL error recovery, protected route redirects, selling submission, admin approval, buyer cart/saved/chat continuity, sold reconciliation, and responsive sanity.

```bash
# Against production preview build (recommended)
npm run build
node tests/regression.mjs --preview

# Against an active dev server (http://127.0.0.1:5173)
node tests/regression.mjs
```

### 2. Phase 8 Comprehensive Verification Suite (`tests/phase8-suite.mjs`)

Full 52-assertion lifecycle, permissions, edge-case, storage corruption, accessibility, `?as=admin`, demo reset, and 10-viewport (× light/dark) `/admin` responsive sweep.

```bash
# Build first, then run against production preview on Chrome or Edge
npm run build
node tests/phase8-suite.mjs --preview --chrome
node tests/phase8-suite.mjs --preview --edge

# Optional: save verification screenshots to a folder
node tests/phase8-suite.mjs --preview --chrome --screenshots-dir=./artifacts
```

#### Summary of Assertions in `phase8-suite.mjs`
- **Guest & Discovery**: Seeded 8-card catalog, zero initial badges, spotlight category URL filters, invalid `minPrice > maxPrice` rejection, `CampusInfoModal` Escape close.
- **Edge & Recovery**: Malformed URL params / out-of-range page recovery, dark-mode `404 NotFound` rendering, malformed `localStorage` JSON crash resilience.
- **Permissions & Security**: Guest redirect from `/saved` and `/admin`, wrong password rejection on existing `@chitkara.edu.in` emails, open-redirect blocking (`//evil.com`), expired `pendingAuthIntent` (20-min TTL) discard, missing-listing intent warning, hiding own pending item immediately on logout, `?as=admin` non-password session init.
- **Accessibility**: Listing image `alt` coverage & heading structure, password toggle input type switching, Forgot Password Escape dismissal, keyboard `ArrowDown` + `Enter` selection on the Sell Listing Condition dropdown.
- **End-to-End Multi-Role Lifecycle**: Seller form validation + double-submit duplicate guard -> Sticky/slide-over inspector geometry (`1440px` / `1280px`) -> Admin approve -> Student B search discovery -> Gallery lightbox + wishlist + duplicate cart guard -> `/saved`, `MeetupReviewModal`, and local Chat composer -> Admin edit-diff reject vs approve price propagation -> Sold visibility, relist, delete, notification count, and `Reset demo data`.
- **Responsive + Runtime Stability**: Zero horizontal overflow across 10 viewports (`320×568` to `2560×1080`) in both light and dark modes on `/admin`, plus zero uncaught page exceptions.

---

## Optional Environment Variables

- `UNIMART_URL`: Target base URL when running without `--preview` (default `http://127.0.0.1:5173`).
- `UNIMART_BROWSER`: `auto`, `chrome`, or `edge`.
- `CHROME_PATH`: Explicit path to Chromium-based browser executable.
- `CDP_PORT`: Override CDP port (`9245` default in `regression.mjs`; `9250`/`9251` in `phase8-suite.mjs`).
- `UNIMART_PREVIEW_PORT`: Override local `vite preview` port (`4173` default; `4176`/`4177` in `phase8-suite.mjs`).

---

## Known Test Boundaries

- **Messaging Prototype Boundary**: Tests verify local per-account browser thread creation and contextual draft pre-fill inside `ChatModal`; live cross-user WebSocket push sync (Uni-Gram backend) is not part of this frontend codebase.
- **External OAuth Redirect**: Tests run offline/locally without real Google OAuth credentials (`VITE_GOOGLE_CLIENT_ID` unset).
- **Browser Engines Tested**: Verified end-to-end on Windows with Google Chrome and Microsoft Edge; Mozilla Firefox is not installed in the verification environment.
