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
# Against demo-mode preview build (required for ?as= and quick-fill demo selectors)
npx vite build --mode demo
node tests/regression.mjs --preview

# Against an active dev server (http://127.0.0.1:5173)
node tests/regression.mjs
```

### 2. Phase 8 Comprehensive Verification Suite (`tests/phase8-suite.mjs`)

Full 52-assertion lifecycle, permissions, edge-case, storage corruption, accessibility, `?as=admin`, demo reset, and 10-viewport (× light/dark) `/admin` responsive sweep.

```bash
# Build in demo mode first, then run against preview on Chrome or Edge
npx vite build --mode demo
node tests/phase8-suite.mjs --preview --chrome
node tests/phase8-suite.mjs --preview --edge

# Optional: save verification screenshots to a folder
node tests/phase8-suite.mjs --preview --chrome --screenshots-dir=./artifacts
```

### 3. M3 Backend Auth & Identity E2E Suite (`tests/m3-auth-backend.mjs`)

Verifies the ordinary production build (`npm run build`, Backend Mode with `!IS_DEMO_MODE`) proxied to a live isolated Java `HttpServer` + MySQL `unimart_test` test server:

- Cold-cache homepage transfer and `< 15 KB` subsetted Material Symbols `.woff2` rendering (`document.fonts`).
- Strictly disabled `?as=admin`, hidden `.unimart-demo-btn`, rejection of hardcoded `mockUsers` credentials by Java/MySQL (`401`), and forged `localStorage` cleanup.
- Honest unconfigured Google Sign-In (`501`) handling.
- Genuine `@chitkara.edu.in` student registration -> OTP email verification (via isolated test-only `RecordingEmailSender`) -> `HttpOnly` cookie session -> reload persistence without inheriting demo listing ownership -> logout revocation -> Forgot-Password OTP reset -> DB-provisioned admin `/admin` access -> responsive overflow & `axe-core` WCAG 2.1 AA checks across light & dark modes.

```powershell
# 1. Compile Java backend & test server (once)
cd backend; $env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"; .\mvnw.cmd test-compile package; cd ..

# 2. Build ordinary production bundle (Backend Mode)
npm run build

# 3. Run M3 backend auth browser suite on Chrome and Edge
node tests/m3-auth-backend.mjs --chrome
node tests/m3-auth-backend.mjs --edge
```

### 4. M4.3 Genuine Marketplace & Admin Multi-User E2E Suite (`tests/m43-marketplace-backend.mjs`)

Runs full multi-user campus marketplace workflows against the ordinary production bundle (`npm run build`), `vite preview`, isolated Java `HttpServer` (`unimart_test`), `@TempDir` local upload storage, and MySQL (`V007`):

- Two genuine Chitkara student accounts (Seller + Buyer) and a DB-provisioned Admin.
- Real compressed JPEG canvas upload (`compressImage`), short title (`PS5`) creation, public/guest non-disclosure of pending listings.
- Mandatory admin moderation reason enforcement, rejection notification -> seller edit & resubmission -> admin approval -> buyer live search, `naturalWidth > 0` photo rendering, persistent MySQL wishlist across reloads, and Campus Cart meetup reconciliation.
- Combined live whole-rupee price update + non-price proposal staging -> HTTP `409` stale-version guard -> proposal approval preserving live price -> sold/relist -> admin removal & masked unavailable wishlist entry -> bulk `Mark all read` notifications -> responsive & `axe-core` WCAG 2.1 AA light/dark verification.

```powershell
# Compile Java backend + test classes, build Backend Mode bundle, then run on Chrome & Edge
node tests/m43-marketplace-backend.mjs --chrome
node tests/m43-marketplace-backend.mjs --edge
```

### 5. M6 Genuine Multi-User Messaging & Polling E2E Suite (`tests/m6-chat-backend.mjs`)

Drives two completely isolated headless browser profiles (Seller + Buyer) plus an unauthorized third-user probe against the ordinary production bundle (`npm run build`), `vite preview`, isolated Java `HttpServer` (`unimart_test`), and MySQL (`V007`):

- Guest `open_chat` intent login replay, conversation creation/reuse deduplication, plain-text body escaping (`0` injected HTML nodes), and server unread/read-receipt updates.
- Live adaptive ~2s/5s/12s REST polling, hidden-tab pause & visibility resume, logout stop, persistent message reactions updating without new messages, and reload persistence.
- Controlled post-commit response-drop simulation confirming idempotent `Retry` with reused `clientMessageId` and zero duplicate rows.
- `beforeSeq` older-history pagination preserving scroll offset, isolated conversation drafts (`#16`), multi-seller `MeetupReviewModal` drafting without auto-sending/cart clearing, `Sold`/`Removed` lifecycle transitions, account-switch race protection, responsive viewports (`320px..1920px`), and `axe-core` WCAG 2.1 AA checks across light & dark themes.

```powershell
node tests/m6-chat-backend.mjs --chrome
node tests/m6-chat-backend.mjs --edge
```

### 6. M7 Hardening & Race-Guard Suites (`tests/m7-unit-race.mjs`, `tests/m7-hardening-audit.mjs`)

- **`tests/m7-unit-race.mjs`**: Unit verification of `wishlistSlice` same-account fetch vs save/remove race protection (`mutationVersion`, `activeOpId`, `recentOpsById`) and pure chat state helpers (`chatHelpers.js` read-cursor safety & send-vs-history race guard).
- **`tests/m7-hardening-audit.mjs`**: End-to-end Chrome & Edge verification against isolated MySQL (`unimart_test`) covering read-cursor safety, send-before-initial-history race, >100-message reaction rotation, polling cycle ownership on logout/account switch, 46-conversation inbox pagination without truncation, and 5/10/20 concurrent-user load benchmarks.

```powershell
node tests/m7-unit-race.mjs
node tests/m7-hardening-audit.mjs --chrome
node tests/m7-hardening-audit.mjs --edge
```

### 7. External QA Validation Suite (`tests/external-qa-suite.mjs`) & Phase 8 Demo Suite

`tests/external-qa-suite.mjs` reconciles 22 core UI, search, autocomplete category clear (`#26`), validation, thumbnail, offline CDN, `og:image`, MySQL post-reload messaging, and light/dark `axe-core` WCAG 2.1 AA checks directly against the ordinary Backend Mode bundle and isolated `IsolatedAuthBrowserServer` (`unimart_test`, `V007`). See [docs/EXTERNAL_QA_MATRIX.md](../docs/EXTERNAL_QA_MATRIX.md) for the full 56-issue and historical 150-check verification ledger.

```bash
npm run build
node tests/external-qa-suite.mjs --chrome
node tests/external-qa-suite.mjs --edge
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

- **Backend Mode vs Demo Mode Boundary**: Ordinary production builds (`npm run build`) run strictly against the Java/MySQL (`V007`) backend (including M5–M7 messaging via `/api/conversations*`); Demo Mode (`npx vite build --mode demo`) remains strictly isolated to local simulated browser fixtures for offline smoke/regression checks (`regression.mjs` and `phase8-suite.mjs`).
- **Test Database Hygiene (`unimart_test`)**: Backend JUnit suites and CDP backend suites treat `unimart_test` as a disposable test schema that is wiped between fixtures. Always run Maven and CDP backend suites **sequentially** (never concurrently) so cleanups do not race against another active test run.
- **External OAuth Redirect**: Tests run offline/locally without real Google OAuth credentials (`VITE_GOOGLE_CLIENT_ID` unset).
- **Browser Engines Tested**: Verified end-to-end on Windows with Google Chrome and Microsoft Edge; Mozilla Firefox is not installed in the verification environment.
