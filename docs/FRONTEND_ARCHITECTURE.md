# UNIMART Frontend Architecture & Performance Guide

## 1. Technology Stack & Architecture

- **Framework**: React 19 + Vite (ESM + Rolldown chunk bundling)
- **Routing**: React Router DOM v7 (`BrowserRouter`, route-level `React.lazy` + `Suspense`)
- **State Management**:
  - **Redux Toolkit (`src/store/`)**: Marketplace catalog (`listingsSlice.js`), saved wishlist (`wishlistSlice.js`), and memoized selectors (`selectors.js` using `createSelector`).
  - **Context API (`src/context/`)**:
    - `AuthContext` (`authContextState.js`): Active session identity, role guards, demo/OAuth sign-in, and sign-out.
    - `ThemeContext` (`themeContextState.js`): Light/dark `data-theme` persistence (`unimart-theme`).
    - `CartContext` (`cartContextState.js`): Account-isolated campus cart items, meetup review modal state, and notifications.
    - `ChatContext` (`chatContextState.js`): Account-isolated peer-to-peer chat threads and composer drafts.
- **Styling**: Tokenized CSS design system (`src/index.css`, `src/Dashboard.css`, route-scoped CSS modules loaded only when their route mounts).

## 2. Performance & Optimization Architecture (Phase 6)

### Route-Level & Overlay Code Splitting
- Non-initial routes (`LoginPage`, `AdminPage`, `ListingDetailsPage`, `SavedPage`, `NotFound`) and `Dashboard` are lazily loaded in `src/App.jsx` via `React.lazy` and a unified `<Suspense fallback={<RouteFallback />}>`.
- Route-scoped stylesheets (`LoginPage.css`, `AdminPage.css`, `ListingDetailsPage.css`, `SavedPage.css`) are bundled cleanly with their lazy route chunks rather than slowing down unrelated routes.
- Conditional heavy modals (`SellListingModal`, `ChatModal`, `MeetupReviewModal`, `CampusInfoModal`, `AdminPreviewModal`) and `imageCompressor.js` load asynchronously on user interaction (`open`), keeping initial load lean while maintaining form state inside hooks/contexts.

### Re-Render & Computation Optimization
- `src/store/selectors.js` wraps derived array selectors (`selectPendingListings`, `selectMyListings`, `selectVisibleListings`) in bounded `createSelector` memoizers keyed by user identity/role, preventing unrelated store mutations (such as wishlist heart toggles) from invalidating catalog arrays.
- `Dashboard.jsx` aggregates pending counts and all category badge counts in a single `O(N)` pass inside `useMemo`, and stabilizes card/grid action callbacks with `useCallback`.
- Context providers (`ThemeContext`, `AuthContext`, `ChatContext`, `CartContext`) expose `useMemo`-stabilized context values and `useCallback` handlers, with hooks separated into `*ContextState.js` modules for Vite Fast Refresh compatibility.
- High-frequency UI components (`ListingCard`, `ListingGrid`, `CategoryBar`, `Navbar`, `RelatedListings`) are memoized with `React.memo`.

### Image Loading Strategy
- `ListingImage` (`src/components/ListingImage.jsx`) applies `decoding="async"` consistently, `loading="eager"` + `fetchPriority="high"` for first-row catalog cards (`eagerImage`) and primary gallery images (`ProductImageGallery.jsx`), and `loading="lazy"` for off-screen cards and gallery thumbnails.

### URL State & Auth Intent Return Preservation
- Filtered marketplace query state (`category`, `q`, `minPrice`, `maxPrice`, `conditions`, `meetupSpot`, `sort`, `page`, `tab`) lives synchronously in URL search parameters (`src/lib/listingUtils.js`).
- `src/lib/pendingAuthIntent.js` stores sanitized internal `returnTo`, optional `returnFrom` marketplace route (e.g., `/?sort=price-asc`), and deferred guest action (`save`, `add_to_cart`, `open_chat`, `open_sell`), preserving `"Back to Marketplace"` filter continuity across login redirects.

## 3. Admin Review Center Architecture (Phase 7 / 7.1)

- **Component Structure**:
  - `src/pages/AdminPage.jsx`: Orchestrates Redux listing moderation state, view navigation (`Overview`, `Pending review`, `All listings`, `Approved`, `Rejected`, `Sold`), filtering, pagination, and modal/inspector coordination.
  - `src/components/admin/AdminSidebar.jsx`: Compact desktop navigation rail and accessible `< 1024px` drawer overlay mapped exclusively to genuine listing status views, theme toggle, marketplace navigation, demo reset, and sign-out.
  - `src/components/admin/AdminSummaryStrip.jsx`: Single horizontal metrics band derived live from Redux store counts (`Pending`, `Total`, `Approved`, `Rejected`, `Sold`, `Approved Value`) plus proportional distribution bar.
  - `src/components/admin/AdminListingInspector.jsx`: Contextual listing inspector docked at `>= 1440px` and slide-over drawer at `1200px–1439px` with photo switcher, enlargement lightbox, `AdminEditDiffViewer`, seller account details, and moderation controls.
  - `src/components/admin/AdminPreviewModal.jsx`: Lazily loaded full review & side-by-side edit comparison modal used for `< 1200px` tablet/mobile inspection and desktop expand view.
  - `src/components/admin/AdminEditDiffViewer.jsx` & `src/components/admin/AdminConfirmModal.jsx`: Shared `computeListingDiff` comparison table and focus-managed confirmation dialog.
  - `src/lib/adminReviewUtils.js`: Shared pure helpers (`resolveListingSellerMeta`, `computeListingDiff`, `getListingPhotos`, `formatAdminTimestamp`) ensuring consistent logic across inline diffs, inspector, and preview modal.
- **Scoped Styling & Responsiveness**: All admin tokens and layout rules live strictly under `.adm-shell` inside `src/pages/AdminPage.css` (warm cream / deep maroon light theme and warm plum-charcoal / rose-gold dark theme, plus subtle category-inspired row hover highlights wired via `CATEGORY_THEME_MAP`), using HTML tables at `>= 992px` and stacked review cards at `< 992px`.

## 4. Running Verification & Regression Tests

1. Build or start the app:
   ```bash
   npm run lint
   npm run build
   npm run dev
   ```
2. Run the portable end-to-end verification suite against a running dev or preview server (`UNIMART_URL` defaults to `http://127.0.0.1:5173`):
   ```bash
   node tests/regression.mjs
   ```
   Or auto-launch against a production preview build:
   ```bash
   node tests/regression.mjs --preview
   ```
