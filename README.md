# UNIMART — Campus Marketplace

A peer-to-peer campus marketplace web application built for **Chitkara University** students and campus administrators. UniMart supports browsing pre-owned textbooks, lab tools, electronics, dorm essentials, and student-made crafts, paired with an admin moderation workflow (`Pending` -> `Approved` / `Rejected`, staged live-edit diffs, and `Sold` lifecycle reconciliation).

> **Full-Stack M7 Freeze Status:** UniMart connects the React 19 marketplace (`Dashboard`, `ListingDetailsPage`, `SavedPage`, `SellListingModal`, `AdminPage`, `CartContext`, persistent wishlist, seller notifications, and real-time buyer-seller `ChatContext`/`ChatModal`) to the Java 21 (`HttpServer`) + MySQL 8.0 (`JDBC`, schema `V007`) backend in standard builds (`npm run build` / `npm run dev`), while preserving an isolated `localStorage` **Demo Mode** (`npx vite build --mode demo` / `VITE_DEMO_MODE=true`). See [docs/MESSAGING_ARCHITECTURE.md](docs/MESSAGING_ARCHITECTURE.md) and [docs/EVALUATION_READINESS.md](docs/EVALUATION_READINESS.md).

---

## Core Features Implemented

- **Marketplace Discovery (`/`)**:
  - Multi-term keyword search with debounced autocomplete suggestions and persistent recent searches.
  - URL-synchronized filters (`category`, `q`, `minPrice`, `maxPrice`, `conditions`, `meetupSpot`, `sort`, `page`, `tab`) via `src/lib/listingUtils.js`.
  - Curated category spotlight cards, pagination, skeleton loaders, responsive mobile filter sheet, and light/dark themes.
- **Dedicated Listing Details (`/listing/:id`)**:
  - Multi-photo gallery with keyboard-navigable fullscreen lightbox, fallback states for broken images, meetup details, and category-matched related listings.
  - Owner action bar (`Mark as Sold` / `Mark as Available`, `Edit Listing`, `Delete Listing`) and guest/student actions (`Save`, `Add to Cart`, `Message Seller`).
- **Authentication & Role Access (`/login`, `/register`)**:
  - **Backend Mode (default `npm run build` / `npm run dev`)**: Genuine Java/MySQL authentication via `/api/auth/*`, `PBKDF2WithHmacSHA256` (`600,000` iterations), opaque `HttpOnly; SameSite=Lax` sessions in MySQL `sessions`, salted OTP verification/recovery challenges in `auth_challenges`, CSRF Origin/header validation, HTTP `429` rate limiting, and zero `mockUsers` or `localStorage` auth fallback. Live email delivery (`SMTP_*`) and server-verified Google OAuth (`GOOGLE_CLIENT_ID`) are disabled honestly (`503`/`501`) until configured.
  - **Demo Mode (`VITE_DEMO_MODE=true` / `npx vite build --mode demo`)**: Enables offline quick-fill buttons (`Admin`, `Satkar Singh`, `Priya K.`), simulated OTP preview, `?as=admin|satkar|priya|guest|<id>` switcher, and Admin `Reset demo data`.
  - Deferred auth intent persistence (`pendingAuthIntent.js` with 15-minute TTL and sanitized internal return URLs).
- **Buyer Workflows (`/saved`, Cart Popover, Meetup Plan, Chat)**:
  - Persistent MySQL wishlist (`/api/wishlist` in Backend Mode, account-isolated `localStorage` in Demo Mode), Shopping Cart with account-scoped local persistence & live backend reconciliation (`Sold`, removed, and price changes), Campus Meetup Review modal (`MeetupReviewModal.jsx`), and persistent student-to-student buyer-seller messaging (`/api/conversations*` with adaptive REST polling, idempotent retries, read receipts, unread counts, and emoji reactions in Backend Mode; isolated local threads in Demo Mode).
  - Persistent MySQL seller moderation notifications (`/api/notifications`, unread badge, `Mark all read`) and automatic buyer reconciliation banners.
- **Seller Workflows (`SellListingModal`)**:
  - Two-step listing submission modal (`Step1Details`, `Step2Photos`) with sample campus images, client-side image compression (`imageCompressor.js`, up to 4 photos), duplicate-submit guards, and staged `pendingEdit` submissions for already-approved listings.
- **Admin Review Center (`/admin`)**:
  - Warm maroon-and-cream moderation workspace (`AdminPage`) with compact responsive sidebar/drawer, live metrics strip (`AdminSummaryStrip`), category and status filtering (`Pending`, `Approved`, `Rejected`, `Sold`), sticky/slide-over `AdminListingInspector`, lazy `AdminPreviewModal`, side-by-side edit diff viewer (`AdminEditDiffViewer`), confirmation modals, and `Reset demo data`.
- **Stability & Recovery**:
  - Top-level React `ErrorBoundary` recovery UI (`Reload Page` / `Return to Marketplace`), theme-aware `NotFound` (404) route, and defensive `localStorage` parsing.

---

## Tech Stack & State Architecture

| Layer | Technology | Usage in UniMart |
| :--- | :--- | :--- |
| **UI & Build** | React 19 + Vite 8 + React Router v7 | `BrowserRouter` SPA with route & modal `React.lazy` code splitting |
| **Redux Toolkit** | `src/store/` (`listingsSlice`, `wishlistSlice`) | Shared catalog items, moderation thunks, wishlist persistence, memoized `createSelector` queries (`selectors.js`) |
| **Context API** | `src/context/` (`AuthContext`, `ThemeContext`, `CartContext`, `ChatContext`) | Session/RBAC state, light/dark `data-theme`, account-isolated cart/notifications, persistent messaging & adaptive polling |
| **UI Styling** | Bootstrap 5 + Custom CSS Tokens | Semantic design tokens (`src/index.css`), subsetted Material Symbols Outlined WOFF2, scoped component/page stylesheets |
| **API & Modes** | `src/api/` + Java 21 `HttpServer` / MySQL `V007` | Ordinary builds talk strictly to `/api/*` via `httpClient.js`; `--mode demo` isolates simulated `db.js` `localStorage` fixtures |
| **Linting & Tests** | `oxlint` + Node CDP Runner (`tests/`) | Zero-dependency Chrome/Edge DevTools Protocol E2E regression & viewport suites |

---

## Requirements & Quick Start

- **Node.js**: `v20+` recommended (`fetch`, built-in `WebSocket`, and ESM support used by Vite and test scripts).
- **npm**: `v10+`.

```bash
# 1. Install exact lockfile dependencies
npm ci

# 2. Start local development server (http://localhost:5173)
npm run dev

# 3. Run static lint check
npm run lint

# 4. Build optimized production bundle into dist/
npm run build

# 5. Preview built dist/ locally (http://127.0.0.1:4173)
npm run preview
```

---

## Demo Accounts & Role Matrix

| Role | Email | Password | Shortcut Query | Permissions |
| :--- | :--- | :--- | :--- | :--- |
| **Campus Admin** | `admin@chitkara.edu.in` | `Unimart@123` | `/?as=admin` | Browse, moderate `/admin` queue, approve/reject new submissions & edit diffs, delete any listing, reset demo data |
| **Student A (Seller/Buyer)** | `satkar0696.becse25@chitkara.edu.in` | `student123` | `/?as=satkar` | Browse, save, cart, chat, create/edit/sell/relist/delete own listings |
| **Student B (Buyer/Seller)** | `priya.k@chitkara.edu.in` | `student123` | `/?as=priya` | Browse, save, cart, chat, owns demo seed listings `#1`, `#3`, `#5`, `#6`, `#7` |
| **Guest** | *(unauthenticated)* | — | `/?as=guest` | Read-only catalog discovery & listing details; gated actions store pending intent and redirect cleanly to `/login` |

---

## Routes Summary

| Route | Component | Access | Purpose |
| :--- | :--- | :--- | :--- |
| `/` | `Dashboard` | Public | Marketplace home catalog, search, filters, spotlights, and quick actions |
| `/login`, `/register` | `LoginPage` | Public | Student/Admin login, Chitkara student registration, OTP reset, demo fillers |
| `/listing/:id` | `ListingDetailsPage` | Public (Approved) / Owner / Admin | Detailed item view, gallery lightbox, related items, chat/cart/owner actions |
| `/saved` | `SavedPage` | Authenticated | Account-isolated wishlist, saved availability notices, quick cart moves |
| `/admin` | `AdminPage` | Admin Only | Moderation Review Center, queue diffs, catalog filter & demo data reset |
| `*` | `NotFound` | Public | Dark/light-aware 404 fallback page |

---

## Verification & Documentation

- **Verification & Regression Suites**:
  - Live backend JUnit/MySQL verification (`unimart_test`), Chrome & Edge `m3-auth-backend.mjs`, Chrome & Edge `m43-marketplace-backend.mjs`, Chrome & Edge `m6-chat-backend.mjs`, Chrome & Edge `m7-hardening-audit.mjs`, `m7-unit-race.mjs`, plus Demo Mode `regression.mjs`, `phase8-suite.mjs`, and `external-qa-suite.mjs`. See [tests/README.md](tests/README.md).
- **Frontend Architecture & Integration Details**: See [docs/FRONTEND_ARCHITECTURE.md](docs/FRONTEND_ARCHITECTURE.md).
- **Project Evaluation / Viva Prep**: See [docs/VIVA_GUIDE.md](docs/VIVA_GUIDE.md).
- **5–8 Minute Demo Playbook**: See [docs/DEMO_GUIDE.md](docs/DEMO_GUIDE.md).
- **External QA Verification Matrix**: See [docs/EXTERNAL_QA_MATRIX.md](docs/EXTERNAL_QA_MATRIX.md).

---

## Static Deployment & SPA Routing Fallback

`npm run build` compiles a pure static SPA into `dist/` (`vite.config.js` uses default root base `/`). Because routes like `/listing/1`, `/saved`, `/login`, and `/admin` are handled client-side by React Router, static hosting platforms must rewrite unknown paths to `/index.html`:

- **Vercel** (`vercel.json`):
  ```json
  {
    "rewrites": [{ "source": "/((?!api/).*)", "destination": "/index.html" }]
  }
  ```
- **Netlify** (`public/_redirects`):
  ```text
  /* /index.html 200
  ```
  *(In a deployed environment with a Java API backend, place a `/api/* <BACKEND_ORIGIN>/api/:splat 200` rule **before** `/* /index.html 200` or route `/api/` at the edge proxy so API requests never rewrite to `index.html`.)*
- **Nginx**:
  ```nginx
  location /api/ {
      proxy_pass http://127.0.0.1:8080;
  }
  location / {
      try_files $uri $uri/ /index.html;
  }
  ```
- **Optional Environment Variable**: `VITE_GOOGLE_CLIENT_ID` paired with backend `GOOGLE_CLIENT_ID` enables Google Identity SSO on `/login`; when absent in Backend Mode, `/api/auth/config` reports Google sign-in disabled (`501 GOOGLE_AUTH_UNCONFIGURED`) while local credential login remains active.

- **Backend & Persistence**:
  - **Backend & Persistence (`backend/`, `database/`) — M2 – M7**: JDK 21-targeted `com.sun.net.httpserver.HttpServer` + Maven Wrapper + MySQL Connector/J 8.4.0 providing `GET /api/health`, `GET /api/ready`, genuine M3 authentication (`/api/auth/*`), M4 marketplace/moderation/wishlist/notifications (`/api/listings/*`, `/api/admin/*`, `/api/wishlist/*`, `/api/notifications/*`), M5–M7 native persistent buyer-seller messaging (`/api/conversations*`) with adaptive REST polling in `ChatContext.jsx` / `chatHelpers.js` / `ChatModal.jsx` / `chatMapper.js`, versioned SQL migrations (`V001`–`V007`), local admin provisioning CLI (`AdminProvisionCli`), and Vite `/api` proxying (`vite.config.js`).

---

## Java Backend & Persistence Foundation (M2 – M7)

- **Prerequisites**: JDK 21+ (verified with JDK `26.0.1` targeting `--release 21`), MySQL Server `8.0+`, Node.js `20+`.
- **Database Setup & Migrations**: See [database/README.md](database/README.md) (`V001` through `V007`).
- **Backend, Auth, Marketplace & Messaging Architecture**: See [backend/README.md](backend/README.md), [docs/AUTHENTICATION_ARCHITECTURE.md](docs/AUTHENTICATION_ARCHITECTURE.md), [docs/MARKETPLACE_ARCHITECTURE.md](docs/MARKETPLACE_ARCHITECTURE.md), and [docs/MESSAGING_ARCHITECTURE.md](docs/MESSAGING_ARCHITECTURE.md).
- **Configuration**: Copy [backend/.env.example](backend/.env.example) to gitignored `backend/.env` or export `APP_HOST`, `APP_PORT`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, optional `SMTP_*` and `GOOGLE_CLIENT_ID`.
- **One-Step Windows Launcher**:
  ```powershell
  .\start-unimart.bat
  ```
- **Manual Backend & Icon Optimization Commands**:
  ```powershell
  # Regenerate subsetted Material Symbols WOFF2 (~11 KB vs 4.03 MB)
  npm run build:icons

  cd backend
  $env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"
  .\mvnw.cmd test "-Dunimart.test.db.enabled=true" "-Dunimart.test.db.name=unimart_test"
  .\mvnw.cmd package
  java -jar target\unimart-backend-0.1.0-SNAPSHOT.jar
  ```
- **Local Admin Provisioning**: See [backend/README.md](backend/README.md) for `AdminProvisionCli`.
- **Evaluation Readiness**: See [docs/EVALUATION_READINESS.md](docs/EVALUATION_READINESS.md) for deployment readiness, environment requirements, and safe demo setup.
- **Vite Proxy**: `vite.config.js` forwards same-origin `/api/*` requests during both `npm run dev` and `npm run preview` to `http://127.0.0.1:8080` (override with `VITE_API_PROXY_TARGET`).

---

## Cloud Mode Architecture (Firebase Spark + Vercel Hobby, ₹0 Budget)

On branch `firebase-backend`, UniMart supports an explicit third deployment target (`VITE_APP_MODE=cloud`, served via `api/index.js` + `api/media.js` on Vercel Hobby) without altering Ordinary Java/MySQL Mode or Demo/Showcase Modes:

| Dimension | Ordinary Mode (Java 21 + MySQL `V007`) | Cloud Mode (`VITE_APP_MODE=cloud`) |
|---|---|---|
| **Hosting & API** | Local `HttpServer` (`:8080`) + Vite proxy | Vercel Hobby SPA + 2 Serverless Functions (`api/index.js`, `api/media.js`) |
| **Authentication** | PBKDF2 (`600k` iters), MySQL `sessions`, SMTP 6-digit OTP | Firebase Auth Spark (native verification/reset links, optional Google SSO), HttpOnly `createSessionCookie`, `revokedSessions`, `sessionsRevokedAtMs`, strict `@chitkara.edu.in` + admin CLI |
| **Primary Database** | MySQL 8.0 (`13` normalized tables, `V001`–`V007`) | Cloud Firestore Standard Spark (ACID multi-doc transactions, deterministic IDs, `C4-v1` schema metadata) |
| **Product Photos** | Local filesystem (`uploads/`) | Private Vercel Blob Hobby (`staged/` -> `attached/` with server-authorized streaming, `uploading` lease recovery, `800 MB` soft quota) |
| **Messaging Sync** | Adaptive REST polling (`2s` / `5s` / `12s`) | Hybrid **Firestore Change-Signal Listener** (`users/{uid}/chatSignals/inbox`, ZERO message bodies) + authenticated incremental REST (`afterSeq` / `updatedAfterMs`) + conservative fallback (`15s`/`30s`/`60s`–`120s`) |

### Local Cloud Mode Emulator Testing
- Copy `.env.cloud.example` to `.env.cloud` for local tests (never commit real secrets or `BLOB_READ_WRITE_TOKEN`).
- Build Cloud Mode pointing to Auth (`:9099`) & Firestore (`:8085`) emulators and execute the full C2/C3/C4 integration and multi-browser CDP suites via `firebase emulators:exec --config firebase.json --only auth,firestore`.
- See [docs/MESSAGING_ARCHITECTURE.md](docs/MESSAGING_ARCHITECTURE.md#6-cloud-mode-messaging--hybrid-realtime-architecture-phase-c4) for complete Firestore collections, transaction boundaries, listener security rules, Spark/Hobby free-tier quota projections (10 / 25 / 50 active students), and remaining **C5 live provisioning prerequisites** (owner Firebase Spark project, Firebase Auth providers & authorized domains, Firestore rules deployment, and live Private Vercel Blob token).

---

## Troubleshooting & Limitations

- **Database Connection Failures (`/api/ready` returns HTTP `503`)**: Ensure MySQL 8.0 is running on `127.0.0.1:3306`, verify `backend/.env` credentials, and apply migrations `V001` through `V007` using [database/README.md](database/README.md).
- **Email Delivery / Google Sign-In Unconfigured Locally**: Without `SMTP_*` variables or `GOOGLE_CLIENT_ID` configured on the Java server, email verification resends, password reset email sends, and Google Sign-In return honest `503`/`501` unconfigured errors rather than simulating success.
- **Stale Vite Dev Cache After Branch Switches**: If the dev server shows an outdated bundle or lazy-import error after pulling changes, stop Vite, delete `node_modules/.vite`, and run `npm run dev -- --force`.
- **External Auth Configuration Boundary (SMTP / Google OAuth)**: Live verification-email sending operates only when valid `SMTP_*` credentials are configured in gitignored `backend/.env`; Google SSO remains honestly disabled (`501`) until `GOOGLE_CLIENT_ID` is provided. Authentication, marketplace listings, moderation, wishlists, notifications, and buyer-seller persistent messaging (`/api/conversations*` + `ChatContext` adaptive polling) run live against Java + MySQL (`V007`).
