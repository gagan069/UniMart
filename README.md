# UNIMART — Campus Marketplace

A peer-to-peer campus marketplace web application built for **Chitkara University** students and campus administrators. UniMart supports browsing pre-owned textbooks, lab tools, electronics, dorm essentials, and student-made crafts, paired with an admin moderation workflow (`Pending` -> `Approved` / `Rejected`, staged live-edit diffs, and `Sold` lifecycle reconciliation), genuine buyer-seller messaging (with reply quotes, message editing, delete for me/everyone, clear chat, archive/unarchive, and inbox search), and persistent private photograph storage.

> **Cloud Architecture (`firebase-backend`):** Production runs on **Vercel Hobby** (`api/index.js` + `api/media.js`), **Firebase Authentication Spark**, **Cloud Firestore Standard Spark** (`asia-south1`, schema `C4-v1`), and **Private Vercel Blob Hobby**, while preserving an isolated `localStorage` **Demo / Public Showcase Mode** (`npx vite build --mode demo` / `VITE_DEMO_MODE=true`). The legacy Java/MySQL implementation remains preserved on branches `final-evaluation` and `final-evaluation-maintenance`.

---

## Core Features Implemented

- **Marketplace Discovery (`/`)**:
  - Multi-term keyword search with debounced autocomplete suggestions and persistent recent searches.
  - URL-synchronized filters (`category`, `q`, `minPrice`, `maxPrice`, `conditions`, `meetupSpot`, `sort`, `page`, `tab`) via `src/lib/listingUtils.js`.
  - Curated category spotlight cards, pagination, branded `UniMartLoader` splash gate, global loading bar, skeleton loaders, responsive mobile filter sheet, and light/dark themes.
- **Dedicated Listing Details (`/listing/:id`)**:
  - Multi-photo gallery with keyboard-navigable fullscreen lightbox, fallback states for broken images, meetup details, and category-matched related listings.
  - Owner action bar (`Mark as Sold` / `Mark as Available`, `Edit Listing`, `Delete Listing`) and guest/student actions (`Save`, `Add to Cart`, `Message Seller`).
- **Authentication & Role Access (`/login`, `/register`)**:
  - **Cloud Mode (`VITE_APP_MODE=cloud`)**: Firebase Authentication Spark (email verification links, password reset links, optional Google SSO), HttpOnly Firebase session cookies (`api/index.js`), `revokedSessions` / `sessionsRevokedAtMs` revocation, strict `@chitkara.edu.in` domain enforcement, dual-mode admin switching, and Firestore-backed distributed rate limiting.
  - **Demo / Public Showcase Mode (`VITE_DEMO_MODE=true` / `npx vite build --mode demo`)**: Offline simulated fixtures and `?as=admin|satkar|priya|guest|<id>` switcher.
  - Deferred auth intent persistence (`pendingAuthIntent.js` with 15-minute TTL and sanitized internal return URLs).
- **Buyer Workflows (`/saved`, Cart Popover, Meetup Plan, Chat)**:
  - Persistent wishlist (`/api/wishlist` in Cloud Mode, account-isolated `localStorage` in Demo Mode), Shopping Cart with live reconciliation (`Sold`, removed, price updates), `MeetupReviewModal`, and full-featured buyer-seller messaging (`ChatContext`, `ChatModal`, Firestore realtime change-signal listener + `afterSeq` / `afterMutationRev` incremental sync, reply quotes, edits, delete for me/everyone, clear chat, archive/unarchive, inbox search, copy, and reactions).
  - Persistent seller moderation notifications (`/api/notifications`, unread badge, `Mark all read`).
- **Seller Workflows (`SellListingModal`)**:
  - Two-step listing submission modal (`Step1Details`, `Step2Photos`) with client-side image compression (`imageCompressor.js`, up to 4 real photos uploaded to Private Vercel Blob), duplicate-submit guards, and staged `pendingEdit` proposals.
- **Admin Review Center (`/admin`)**:
  - Moderation workspace (`AdminPage`) with responsive sidebar/drawer, live metrics strip (`AdminSummaryStrip`), sticky/slide-over `AdminListingInspector`, lazy `AdminPreviewModal`, and side-by-side edit diff viewer (`AdminEditDiffViewer`).

---

## Tech Stack

| Layer | Technology | Usage in UniMart |
| :--- | :--- | :--- |
| **Frontend** | React 19 + Vite 8 + React Router v7 | `BrowserRouter` SPA with route/modal lazy splitting & vendor chunking (`vite.config.js`) |
| **State** | Redux Toolkit + Context API | `listingsSlice`, `wishlistSlice`, `AuthContext`, `ThemeContext`, `CartContext`, `ChatContext` + `ChatSummaryContext` |
| **Styling** | Bootstrap 5 + Custom CSS Tokens | Design tokens (`src/index.css`), thin maroon/rose scrollbars, subsetted Material Symbols WOFF2 |
| **Cloud Backend** | Vercel Node.js 22.x (`bom1`) | `api/index.js` + `api/media.js` backed by `server/cloud/` |
| **Auth & DB** | Firebase Auth + Cloud Firestore (`asia-south1`) | Multi-doc ACID transactions, security rules (`firebase/firestore.rules`), composite indexes (`firebase/firestore.indexes.json`) |
| **Storage** | Private Vercel Blob (`unimart-photos`) | Private staged/attached product photos streamed through server authorization |
| **QA & Lint** | `oxlint` + Node CDP Suites (`tests/`) | Chrome/Edge DevTools Protocol E2E suites + Firebase Auth/Firestore emulator suites |

---

## Quick Start

```bash
# 1. Install dependencies
npm ci

# 2. Lint check
npm run lint

# 3. Run local Cloud Mode development server (with .env.cloud configured)
node server/cloud/localDevServer.mjs
npm run dev

# 4. Build Cloud Mode or Demo Mode
npx vite build --mode cloud
npx vite build --mode demo
```

See [tests/README.md](tests/README.md) for running Cloud Emulator and Demo CDP verification suites.

---

## P1 — Authenticated API Performance Optimization

- **Parallelized Session Verification (`server/cloud/authGuard.js`)**: Runs `auth.verifySessionCookie(rawCookie, true)` concurrently with `db.getAll(users/{sub}, revokedSessions/{hash})` while strictly verifying `speculativeUid === decoded.uid` (discarding prefetched data on verification failure and falling back to `users/{decoded.uid}` on mismatch), plus per-request `WeakMap` reuse within a single HTTP request and zero cross-request caching.
- **Auth Session Rate-Limit Parallelization (`server/cloud/handlers/authHandlers.js`)**: Validates request payload and rejects privileged fields before executing distributed rate-limit checks (`enforceDistributedRateLimit` + `checkDistributedRateLimit`) in parallel on `POST /api/auth/session`.
- **Paginated & Parallel Conversation Hydration (`server/cloud/handlers/messagingHandlers.js`)**: Slices `scopedInboxDocs` to the requested page before fetching documents when no search query is active, and hydrates `conversations`, `listings`, and `users` in one parallel `Promise.all` using inbox metadata hints.
- **Chat Poll Parallelization (`src/context/ChatContext.jsx`)**: Runs active conversation polling, unread count, and periodic inbox refresh concurrently in `runPollCycle`.

---

## P2 — Background Photo Uploads & Faster Listing Publishing

- **Immediate Background Uploads (`src/hooks/useListingForm.js`, `src/components/SellListingModal/Step2Photos.jsx`)**: Starts image compression and `POST /api/media/upload` immediately upon photo selection with bounded concurrency (`MAX_UPLOAD_CONCURRENCY = 2`), independent per-photo states (`queued`, `processing`, `uploading`, `uploaded`, `failed`, `existing`), single-photo retry, and zero re-upload on listing submission.
- **Publish Workflow (`src/components/SellListingModal/SellListingModal.jsx`, `src/hooks/useListingForm.js`)**: Awaits active background uploads with `"Finishing photo upload…"` before submitting pre-uploaded `uploadId`s, blocks submission if any photo failed, and displays `"Submitted for review: your item will appear once an admin approves it."` upon authoritative confirmation.
- **Safe Orphan Reclamation (`server/cloud/handlers/mediaHandlers.js`, `src/api/listingsApi.js`)**: Adds `DELETE /api/media/upload/{uploadId}` with strict `ownerUid` and `staging`/`uploading` unattached-only enforcement, triggered on photo removal, modal abandon, account switch, or `pagehide`, while preserving `/api/admin/media/cleanup` for abrupt tab closures.

---

## P6 — Secure Source Backups & Secret Protection

- **Command**: Run `npm run backup` (or `node scripts/backup.mjs --strict-clean` to fail if the working tree has uncommitted changes).
- **Output**: Creates `backups/UniMart-backup-YYYY-MM-DD_HHMMSS-<shortSha>.zip` from committed `HEAD` only (cross-platform Windows & WSL via `git archive`). Uncommitted edits are warned and excluded.
- **Included vs. Excluded**: Includes source code, lockfile, `firebase/firestore.rules`, `firebase/firestore.indexes.json`, `vercel.json`, tests, and placeholder templates (`.env.cloud.example`, `.env.demo`). Excludes `.env*` secrets, `.vercel/`, `node_modules/`, `dist/`, `.git/`, private keys, service-account JSONs, logs, and production Firestore/Blob data (this is a source-code package, not a production database backup).
- **Validation & Secret Scanning**: Scans committed `HEAD` files for private keys, service-account credentials, Blob/OAuth/GitHub tokens, and validates every ZIP entry before printing a SHA-256 summary. If a genuine secret is detected, abort sharing immediately, remove it from tracked files, and rotate the exposed credential in Firebase/Vercel/GitHub before committing.
- **Restore**: Extract the ZIP into a clean directory, run `npm ci`, configure authorized environment variables separately for Cloud Mode (or run `npx vite build --mode demo` for Demo Mode), and run `npm run lint && npm run build`.
