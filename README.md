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
  - When built in demo mode (`VITE_DEMO_MODE=true` / `npx vite build --mode demo`), includes demo quick-fill buttons (`Admin`, `Satkar Singh`, `Priya K.`), simulated OTP preview, `?as=admin|satkar|priya|guest|<id>` URL switcher, and Admin `Reset demo data`. Standard `npm run build` disables demo shortcuts. Optional Google Identity SSO (`VITE_GOOGLE_CLIENT_ID`) is restricted to `@chitkara.edu.in` accounts.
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

- **Backend & Persistence**:
  - **Current Frontend Demo Mode (`src/api/`)**: Active UI still runs cleanly offline using `localStorage` persistence with in-memory fallback (`memoryStore`) and ~300ms simulated latency.
  - **New Java Backend & MySQL Foundation (`backend/`, `database/`) — M2**: JDK 21-targeted `com.sun.net.httpserver.HttpServer` + Maven Wrapper + MySQL Connector/J 8.4.0 providing `GET /api/health`, `GET /api/ready`, versioned SQL schema (`V001__foundation.sql`), and Vite `/api` proxying (`vite.config.js`). Marketplace CRUD, authentication, and messaging remain on demo mode until **M3–M6**.

---

## Java Backend & MySQL Foundation (M2)

- **Prerequisites**: JDK 21+ (verified with JDK `26.0.1` targeting `--release 21`), MySQL Server `8.0+`, Node.js `20+`.
- **Database Setup & Migrations**: See [database/README.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/README.md) (`V001__foundation.sql` creates `schema_migrations` and `users`).
- **Backend Guide & Endpoints**: See [backend/README.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/backend/README.md) (`GET /api/health`, `GET /api/ready`).
- **Configuration**: Copy [backend/.env.example](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/backend/.env.example) to gitignored `backend/.env` or export `APP_HOST`, `APP_PORT`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`.
- **One-Step Windows Launcher**:
  ```powershell
  .\start-unimart.bat
  ```
- **Manual Backend Commands**:
  ```powershell
  cd backend
  $env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"
  .\mvnw.cmd test
  .\mvnw.cmd package
  java -jar target\unimart-backend-0.1.0-SNAPSHOT.jar
  ```
- **Vite Proxy**: `vite.config.js` forwards same-origin `/api/*` requests during both `npm run dev` and `npm run preview` to `http://127.0.0.1:8080` (override with `VITE_API_PROXY_TARGET`).

---

## Troubleshooting & Limitations

- **Database Connection Failures (`/api/ready` returns HTTP `503`)**: Ensure MySQL 8.0 is running on `127.0.0.1:3306`, verify `backend/.env` credentials, and apply [V001__foundation.sql](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/migrations/V001__foundation.sql) using [database/README.md](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/README.md).
- **Stale Vite Dev Cache After Branch Switches**: If the dev server shows an outdated bundle or lazy-import error after pulling changes, stop Vite, delete `node_modules/.vite`, and run `npm run dev -- --force`.
- **Single-Browser Local Persistence (Current Demo Mode)**: Demo listings, newly registered users, saved items, cart items, notifications, and chat messages still live in browser `localStorage` until **M3–M6** wire authentication, listings, and persistent messaging to Java + MySQL.
- **Uni-Gram Boundary**: Native UniMart messaging is being built directly inside UniMart (`M3–M6`); no external Uni-Gram server is integrated.
