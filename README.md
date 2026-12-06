# UNIMART — Campus Marketplace

A peer-to-peer campus marketplace web application built for **Chitkara University** students and campus administrators. UniMart supports browsing pre-owned textbooks, lab tools, electronics, dorm essentials, and student-made crafts, paired with an admin moderation workflow (`Pending` -> `Approved` / `Rejected`, staged live-edit diffs, and `Sold` lifecycle reconciliation).

> **Prototype Note:** This repository is the standalone React frontend backed by a simulated localStorage REST API (`src/api/`). It requires no running database or external server to build, demo, or evaluate.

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
  - Email/password login and persistent local account registration restricted to `@chitkara.edu.in` domain rules (`unimart_db_users_v6`).
  - Demo quick-fill buttons (`Admin`, `Satkar Singh`, `Priya K.`), password visibility toggle, OTP password-reset flow (`mockUsers.js`), optional Google Identity SSO (`VITE_GOOGLE_CLIENT_ID`), and `?as=admin|satkar|priya|guest|<id>` URL demo switcher.
  - Deferred auth intent persistence (`pendingAuthIntent.js` with 15-minute TTL and sanitized internal return URLs).
- **Buyer Workflows (`/saved`, Cart Popover, Meetup Plan, Chat)**:
  - Account-isolated Wishlist (`/saved` backed by `wishlistSlice.js`), Shopping Cart with seller grouping, Campus Meetup Review modal (`MeetupReviewModal.jsx`), and editable seller inquiry drafts (`ChatContext` + `ChatModal`).
  - Account-isolated notification feed and automatic buyer reconciliation banners when saved/cart items change price, title, or are marked `Sold` or deleted.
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
| **Context API** | `src/context/` (`AuthContext`, `ThemeContext`, `CartContext`, `ChatContext`) | Session/RBAC state, light/dark `data-theme`, account-isolated cart/notifications, local peer chat threads |
| **UI Styling** | Bootstrap 5 + Bootstrap Icons + Custom CSS | Semantic design tokens (`src/index.css`), Material Symbols Outlined icons, scoped component/page stylesheets |
| **Mock Backend** | `src/api/` (`db.js`, `authApi.js`, `listingsApi.js`) | `localStorage` persistence with in-memory fallback (`memoryStore`) and ~300ms simulated latency |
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
| **Student B (Buyer/Seller)** | `priya1042.becse25@chitkara.edu.in` | `student123` | `/?as=priya` | Browse, save, cart, chat, owns demo seed listings `#1`, `#3`, `#5`, `#6`, `#7` |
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

- **Regression Tests**: See [tests/README.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/tests/README.md) (`node tests/regression.mjs --preview` and `node tests/phase8-suite.mjs --preview`).
- **Frontend Architecture & Integration Boundaries**: See [docs/FRONTEND_ARCHITECTURE.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/docs/FRONTEND_ARCHITECTURE.md).
- **Project Evaluation / Viva Prep**: See [docs/VIVA_GUIDE.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/docs/VIVA_GUIDE.md).
- **5–8 Minute Demo Playbook**: See [docs/DEMO_GUIDE.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/docs/DEMO_GUIDE.md).

---

## Static Deployment & SPA Routing Fallback

`npm run build` compiles a pure static SPA into `dist/` (`vite.config.js` uses default root base `/`). Because routes like `/listing/1`, `/saved`, `/login`, and `/admin` are handled client-side by React Router, static hosting platforms must rewrite unknown paths to `/index.html`:

- **Vercel** (`vercel.json`):
  ```json
  {
    "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
  }
  ```
- **Netlify** (`public/_redirects`):
  ```text
  /* /index.html 200
  ```
- **Nginx**:
  ```nginx
  try_files $uri $uri/ /index.html;
  ```
- **Optional Environment Variable**: `VITE_GOOGLE_CLIENT_ID` enables real Google Identity SSO on `/login`. Without it, `/login` cleanly falls back to demo accounts, local student credentials, and OTP flows.

---

## Troubleshooting & Limitations

- **Stale Vite Dev Cache After Branch Switches**: If the dev server shows an outdated bundle or lazy-import error after pulling changes, stop Vite, delete `node_modules/.vite`, and run `npm run dev -- --force`.
- **Single-Browser Local Persistence**: Demo listings, newly registered users, saved items, cart items, notifications, and chat messages live in browser `localStorage`. Clearing site data or clicking `Reset demo data` in `/admin` restores the seeded 8-item campus catalog.
- **Uni-Gram Companion Boundary**: UniMart's in-app chat (`ChatModal` / `ChatContext`) stores local browser-side listing inquiry threads for self-contained frontend demos. External real-time cross-user Uni-Gram servers and Java/MySQL backend APIs are intentionally outside this repository's Phase 8 frontend scope (see [docs/FRONTEND_ARCHITECTURE.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/docs/FRONTEND_ARCHITECTURE.md)).
