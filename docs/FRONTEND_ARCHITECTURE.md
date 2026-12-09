# UNIMART Frontend Architecture & Engineering Guide

## 1. Technology Stack & Architecture

- **Framework**: React 19 + Vite 8 (ESM + Rolldown chunk bundling)
- **Routing**: React Router DOM v7 (`BrowserRouter`, route-level `React.lazy` + `Suspense`, global `<ErrorBoundary>`, theme-aware `NotFound` 404)
- **State Management**:
  - **Redux Toolkit (`src/store/`)**: Marketplace catalog (`listingsSlice.js`), saved wishlist (`wishlistSlice.js`), and memoized role/owner selectors (`selectors.js` using `createSelector`).
  - **Context API (`src/context/`)**:
    - `AuthContext` (`authContextState.js`): Server-authoritative session hydration (`GET /api/auth/session` with `loading`/`authenticated`/`unauthenticated`/`unavailable` states, `BroadcastChannel` + storage-ping cross-tab logout/login sync) in ordinary builds, and `?as=` demo switcher / simulated login ONLY when `VITE_DEMO_MODE=true`.
    - `ThemeContext` (`themeContextState.js`): Light/dark `data-theme` persistence (`unimart-theme`).
    - `CartContext` (`cartContextState.js`): Mode-scoped, account-isolated campus cart items (`demo_<id>` vs `backend_<id>`), `MeetupReviewModal` state, listing-change reconciliation notices, and account-specific notifications (`accountStorage.js`).
    - `ChatContext` (`chatContextState.js`): Mode-scoped, account-isolated buyer-seller chat threads, server-mapped conversation/message state (`chatMapper.js`), per-conversation editable drafts, adaptive REST polling (`2s`/`5s`/`12s`), and Demo Mode simulated local threads.
- **Styling & Icon Optimization**: Tokenized CSS design system (`src/index.css`, `src/Dashboard.css`, route-scoped CSS loaded only with lazy routes; `.material-symbols-outlined` bounded to `1em × 1em`). Material Symbols Outlined is bundled via a reproducible local ligature subset (`scripts/subset-material-symbols.mjs` -> `src/assets/fonts/material-symbols-outlined-subset.woff2`, shrinking font weight from `4.03 MB` to `10.86 KB`).

## 2. Performance & Optimization Architecture

### Route-Level & Overlay Code Splitting
- Non-initial routes (`LoginPage`, `AdminPage`, `ListingDetailsPage`, `SavedPage`, `NotFound`) and `Dashboard` are lazily loaded in `src/App.jsx` via `React.lazy` inside a shared `<ErrorBoundary>` and `<Suspense fallback={<RouteFallback />}>`.
- Route stylesheets (`LoginPage.css`, `AdminPage.css`, `ListingDetailsPage.css`, `SavedPage.css`) are bundled cleanly with their lazy route chunks rather than blocking initial paint of unrelated routes.
- Conditional heavy modals (`SellListingModal`, `ChatModal`, `MeetupReviewModal`, `CampusInfoModal`, `AdminPreviewModal`) and `imageCompressor.js` load dynamically when opened.

### Re-Render & Computation Optimization
- `src/store/selectors.js` wraps derived array filters (`selectPendingListings`, `selectMyListings`, `selectVisibleListings`) in bounded `createSelector` memoizers keyed by `(items, userId, role)` so unrelated state changes (such as wishlist toggles) do not re-allocate catalog arrays.
- `Dashboard.jsx` computes pending counts and category counts in a single `O(N)` pass inside `useMemo` and stabilizes card/grid action callbacks with `useCallback`.
- Context providers (`ThemeContext`, `AuthContext`, `CartContext`, `ChatContext`) memoize context values with `useMemo` and split hook declarations into `*ContextState.js` modules to keep Vite Fast Refresh clean.
- High-frequency UI components (`ListingCard`, `ListingGrid`, `CategoryBar`, `Navbar`, `RelatedListings`) use `React.memo`.

### Image Loading Strategy
- `ListingImage` (`src/components/ListingImage.jsx`) applies `decoding="async"`, `loading="eager"` + `fetchPriority="high"` for above-the-fold catalog cards (`eagerImage`) and primary gallery photos (`ProductImageGallery.jsx`), and `loading="lazy"` for secondary gallery thumbnails and below-the-fold cards. Broken images render a styled icon fallback container cleanly without crashing layout.

### URL State & Auth Intent Return Preservation
- Filtered marketplace query state (`category`, `q`, `minPrice`, `maxPrice`, `conditions`, `meetupSpot`, `sort`, `page`, `tab`) lives synchronously in URL search parameters (`src/lib/listingUtils.js`), with validation clamping malformed page numbers and rejecting invalid price ranges (`minPrice > maxPrice`).
- `src/lib/pendingAuthIntent.js` stores sanitized internal `returnTo`, optional `returnFrom` marketplace route, and deferred action (`save`, `add_to_cart`, `open_chat`, `open_sell`) with a 15-minute TTL. `sanitizeInternalPath` strictly rejects external protocols and protocol-relative `//` URLs.

## 3. Admin Review Center Architecture

- **Component Structure**:
  - `src/pages/AdminPage.jsx`: Coordinates Redux moderation thunks, view tabs (`Overview`, `Pending review`, `All listings`, `Approved`, `Rejected`, `Sold`), search/category filters, pagination, inspector selection, and confirmation dialogs.
  - `src/components/admin/AdminSidebar.jsx`: Fixed desktop rail (`>= 1024px`) and accessible drawer overlay (`< 1024px`) for queue filters, theme toggle, marketplace link, demo reset, and sign-out.
  - `src/components/admin/AdminSummaryStrip.jsx`: Live Redux-derived moderation metrics (`Needs review`, `Total listings`, `Approved`, `Rejected`, `Sold`, `Approved value`) and proportional distribution bar.
  - `src/components/admin/AdminListingInspector.jsx`: Contextual inspector docked sticky at `>= 1440px` and slide-over fixed drawer at `1200px–1439px` with photo switcher, zoom lightbox, `AdminEditDiffViewer`, seller identity block, and moderation controls.
  - `src/components/admin/AdminPreviewModal.jsx`: Lazily loaded full review & side-by-side edit diff modal for `< 1200px` screens and desktop expand mode.
  - `src/components/admin/AdminEditDiffViewer.jsx` & `src/components/admin/AdminConfirmModal.jsx`: Shared `computeListingDiff` table and accessible confirm/cancel dialog.
  - `src/lib/adminReviewUtils.js`: Shared pure helpers (`resolveListingSellerMeta`, `computeListingDiff`, `getListingPhotos`, `formatAdminTimestamp`).
- **Scoped Styling**: All Admin Review Center styles live inside `.adm-shell` in `src/pages/AdminPage.css` using warm maroon/cream (light) and warm plum-charcoal/rose-gold (dark) variables plus subtle category row hover tints via `CATEGORY_THEME_MAP`.

## 4. Final Stability & Security Hardening (Phase 8)

- **Registration & Credential Integrity (`LoginPage.jsx`, `mockUsers.js`, `AuthContext.jsx`)**: New student registrations persist via `auth.register` into `unimart_db_users_v6`; wrong passwords for existing `@chitkara.edu.in` emails are explicitly rejected instead of synthesizing temporary sessions; `?as=` deep-links strip passwords before seeding session state and resolve cleanly against mount effects; OTP reset updates both seed and registered local users.
- **Strict Ownership & Thunk Gating (`constants.js`, `Dashboard.jsx`, `ListingDetailsPage.jsx`, `SavedPage.jsx`)**: `isUserListingOwner` checks matching `seller_id` strictly when present (preventing false name-prefix matches), and listing mutation UI checks Redux `.fulfilled.match(...)` before dispatching buyer/seller notifications or success feedback.
- **Account Isolation & Input Hygiene (`useListingForm.js`, `accountStorage.js`, `CartContext.jsx`)**: Switching accounts or logging out resets open sell-modal state; `sanitizeInternalPath` blocks open redirects including `//evil.com`; corrupted `localStorage` JSON fails safely to clean defaults.
- **Accessibility & Error Recovery (`ErrorBoundary.jsx`, `NotFound.jsx`, `Navbar.jsx`, `Step1Details.jsx`, `SpotlightCard.jsx`, `index.css`)**: Added React error boundary recovery UI, dark-mode CSS variable styling for 404, keyboard navigation on custom Condition dropdown (`ArrowUp`/`ArrowDown`/`Enter`/`Escape`), Enter/Space activation on Navbar brand, Space scroll guard on spotlight buttons, and Escape dismissal on Forgot Password dialog.

## 5. Production Bundle & Route Lab Telemetry

Measured on `npm run build` (Vite `v8.2.2`, `135` modules, built in `317ms`) and headless Google Chrome over uncached `vite preview`:

- **Key Chunks (gzipped)**:
  - Main app entry (`index-*.js`): `261.20 kB` (`84.07 kB` gzip)
  - Main CSS (`index-*.css`): `6.53 kB` (`2.02 kB` gzip)
  - Lazy `Dashboard` (`Dashboard-*.js` + CSS): `37.79 kB` (`10.43 kB` gzip) + `74.98 kB` (`12.86 kB` gzip)
  - Lazy `AdminPage` (`AdminPage-*.js` + CSS): `54.14 kB` (`11.90 kB` gzip) + `35.62 kB` (`6.78 kB` gzip)
  - Lazy `AdminPreviewModal`: `9.62 kB` (`2.64 kB` gzip)
- **Uncached `vite preview` Route Lab Metrics (Chrome 1366×768)**:
  - `/` (`Dashboard`): FCP `624 ms`, LCP `1068 ms`, CLS `0.004`, `0` long tasks, `137.85 KB` JS transferred
  - `/login` (`LoginPage`): FCP `480 ms`, LCP `796 ms`, CLS `0`, `0` long tasks, `119.48 KB` JS transferred
  - `/listing/1` (`ListingDetailsPage`): FCP `444 ms`, LCP `1084 ms`, CLS `0.0103`, `0` long tasks, `131.22 KB` JS transferred
  - `/saved` (`SavedPage`): FCP `472 ms`, LCP `1084 ms`, CLS `0.0015`, `0` long tasks, `127.23 KB` JS transferred
  - `/admin` (`AdminPage`): FCP `436 ms`, LCP `788 ms`, CLS `0.1458`, `0` long tasks, `121.38 KB` JS transferred

## 6. Backend Mode (M3 + M4.1–M4.3 + M5–M7) Integration

- **Backend Mode (`!IS_DEMO_MODE`)**:
  - `src/api/httpClient.js` enforces same-origin `HttpOnly; SameSite=Lax` credentials, `X-Requested-With: UniMart` CSRF protection, `AbortController` propagation, GET-only transient retry, and structured HTTP `409` conflict metadata.
  - `src/api/listingMapper.js` safely normalizes `BIGINT` listing/seller IDs as strings and keeps `version` / `proposalVersion` tokens intact across `isUserListingOwner`, `canManageListing`, `selectors.js`, `listingsApi.js`, `wishlistApi.js`, `notificationsApi.js`, and `CartContext.jsx`.
  - `Dashboard.jsx`, `ListingDetailsPage.jsx`, `SavedPage.jsx`, `useListingForm.js`, `AdminPage.jsx`, and `AdminConfirmModal.jsx` perform genuine Java/MySQL (`V007`) reads and writes, server-side search/multi-condition filter/pagination, real JPEG compression uploads, mandatory moderation reasons, partial combined price/content update recovery, account-epoch/request-ID/`mutationVersion`-guarded wishlist state (`wishlistSlice.js`), and explicit `409` conflict refreshes with zero silent demo fallback.
  - **M6–M7 Persistent Buyer-Seller Messaging (`chatApi.js`, `chatMapper.js`, `chatHelpers.js`, `ChatContext.jsx`, `ChatModal.jsx`, `FloatingChatButton.jsx`, `MeetupReviewModal.jsx`)**:
    - Preserves `BIGINT` database IDs as trimmed strings end-to-end; determines sender ownership strictly by server user IDs (`senderId`) and renders bodies as plain React text nodes (no `dangerouslySetInnerHTML`).
    - Coordinates adaptive sequential REST polling with monotonic `pollCycleIdRef` cycle ownership (`2000ms` active visible thread, `5000ms` open inbox list, `12000ms` minimized/closed authenticated background, paused when `document.hidden`, immediate refresh on `visibilitychange`/`focus`/`online`, exponential backoff + `Retry-After`, stopped cleanly on logout, thread switch, or `401`).
    - Supports `beforeSeq` scroll-preserving older history pagination, bounded contiguous `afterSeq` catch-up loops, periodic recent-window plus rotating `>100`-message older-chunk refreshes so reactions & read receipts stay synchronized, `reconcileSendOutcomeInThread` send-vs-initial-history isolation, idempotent `clientMessageId` retries (`200` replay / `409` conflict handling), explicit `set`/`remove` single-reaction-per-user requests with poll epoch guards, visible-only `markAsRead` strictly using actually incorporated `latestIncomingSeq`, and `accountEpochRef` isolation across account switches.
- **Demo Mode (`VITE_DEMO_MODE=true` / `--mode demo`)**: Preserves isolated `localStorage` simulation (`listingsDemoApi.js`, `SEEDED_USERS`, `?as=`, `Reset demo data`, and local demo chat drafts) cleanly for offline demonstration and regression tests without hitting `/api/conversations*`.
