# UNIMART — Project Evaluation & Viva Guide

This guide summarizes UNIMART's architecture, domain design rules, technical trade-offs, and key talking points for technical interviews and college project evaluations.

---

## 1. Project Overview & Problem Statement

- **What it solves:** Campus students frequently buy textbooks, lab equipment, electronics, and handmade crafts every semester and discard them afterward. Existing public classifieds suffer from external strangers, spam, and unsafe off-campus meetups.
- **How UNIMART solves it:** Restricts participation to `@chitkara.edu.in` identities, introduces faculty/admin pre-publication moderation (`Pending` -> `Approved`), protects live catalog integrity by staging seller edits as diffable `pendingEdit` requests, and focuses fulfillment on trusted on-campus meetup locations (e.g., Library Entrance, Academic Block, Hostel).

---

## 2. Core Technical Stack & Rationale

- **React 19 + Vite 8 + React Router DOM v7**: Provides fast HMR in development, ES module tree-shaking, lazy route loading (`React.lazy` + `Suspense`), and clean client-side navigation (`/`, `/login`, `/listing/:id`, `/saved`, `/admin`).
- **Why Hybrid Redux Toolkit + Context API?**
  - **Redux Toolkit (`src/store/`)** manages core shared marketplace entities (`listingsSlice.js`, `wishlistSlice.js`) that require standardized async thunks (`fetchListings`, `createListingAction`, `updateListingAction`, `deleteListingAction`, `approveListingAction`, `rejectListingAction`) and memoized role-filtered selectors (`selectors.js` using `createSelector`).
  - **React Context API (`src/context/`)** isolates session & UI workflows (`AuthContext`, `ThemeContext`, `CartContext`, `ChatContext`) with `useMemo`-stabilized provider values and per-account `localStorage` keys (`unimart_cart_v1_<userId>`, `unimart_notifs_v1_<userId>`, `unimart_chat_v1_<userId>`).
- **Simulated API Layer (`src/api/`)**: `db.js`, `authApi.js`, and `listingsApi.js` mimic REST async latency (~300ms) and schema separation while persisting state in `localStorage` (plus an in-memory `memoryStore` fallback if browser storage is restricted).

---

## 3. Listing Moderation & Lifecycle State Machine

```text
Guest / Student A submits Sell form (Step 1 -> Step 2)
   │
   ▼
[Pending] (Visible ONLY to Student A & Admin)
   ├── Admin Rejects ──▶ [Rejected] (Owner notified; can revise & resubmit)
   └── Admin Approves ─▶ [Approved] (Public in catalog & /listing/:id)
                            │
                            ├── Seller edits live item ──▶ hasPendingEdit: true (live copy stays unchanged!)
                            │      ├── Admin Rejects Edit ─▶ Clears pendingEdit; live item untouched
                            │      └── Admin Approves Edit ─▶ Merges changes, updates buyer Cart/Saved
                            │
                            ├── Seller Marks as Sold ───▶ [Sold] (Removed from public catalog; owner keeps card;
                            │                              buyer Cart/Saved items pruned with reconciliation notice)
                            │      └── Seller Relists ──▶ [Approved] (Public again)
                            │
                            └── Owner / Admin Deletes ──▶ Permanently removed; buyer Cart/Saved cleaned up
```

**Why stage non-price edits with `pendingEdit` while allowing price-only updates live?**  
To prevent bait-and-switch moderation bypasses (for example, getting an approved textbook switched to a completely different item via title, description, or photo changes). Price-only edits apply immediately and sync cleanly onto any queued pending edit as well as buyer Cart items, whereas non-price edits stay staged in `listing_pending_edits` so buyers keep seeing the previously approved item until Admin inspects `AdminEditDiffViewer.jsx` and approves.

---

## 4. Security, Privacy & Reliability Mechanisms

1. **Role-Based Access & Visibility Guards (`src/lib/permissions.js`, `selectors.js`)**:
   - Guests accessing `/saved` are redirected to `/login` cleanly; non-admins accessing `/admin` are redirected back to `/`.
   - `selectVisibleListings` returns approved items to guests/other students while letting owners inspect their own pending/rejected/sold items, preventing leaks on direct `/listing/:id` navigation.
   - `isUserListingOwner` (`src/lib/constants.js`) enforces strict `seller_id` equality whenever IDs are present.
2. **Safe Redirects & Auth Intents (`src/lib/pendingAuthIntent.js`)**:
   - Deferred actions (`save`, `add_to_cart`, `open_chat`, `open_sell`) expire after 15 minutes (`TTL`) and validate internal paths via `sanitizeInternalPath`, blocking external URLs and protocol-relative `//evil.com` redirects.
   - Passwords are stripped from active session objects stored in `unimart_active_session_user_v1` (`AuthContext.jsx`).
3. **Resilience & Crash Recovery**:
   - Top-level `ErrorBoundary.jsx` catches unexpected render exceptions and offers one-click recovery (`Reload Page` or `Return to Marketplace`).
   - Safe `localStorage` JSON parsing prevents corrupted storage entries from crashing initial hydration.
   - `imageCompressor.js` resizes/compresses uploaded images client-side before storing data URLs, staying safely within `localStorage` quota limits.

---

## 5. Likely Evaluator Questions & Concise Answers

**Q1: Why isn't there a full multi-user backend connected for logins, listings, and chat yet?**  
  This evaluation phase (`Phase 8.1`) keeps authentication, marketplace listings, and messaging on the standalone frontend `localStorage` simulation layer (`src/api/*`), while **M2 / M2.1** already established the real JDK 21 `HttpServer` + MySQL 8.0 foundation (`GET /api/health`, `GET /api/ready`, `V001__foundation.sql`). Moving auth, listings, and persistent multi-device messaging onto MySQL is intentionally scheduled for **M3–M6** without rewriting UI components.
- **Q2: Why did you split `CartContext` and `ChatContext` out of Redux while keeping `listings` and `wishlist` in Redux?**  
  Catalog moderation involves multi-action async thunks and cross-component derived selectors (`createSelector` filtering by user/role/status), which fits Redux Toolkit cleanly. Cart reconciliation, editable inquiry drafts, theme preference, and auth context are session-scoped concerns cleanly isolated inside lightweight React Context providers.
- **Q3: How do you ensure responsive design doesn't overflow on narrow screens (e.g., 320px)?**  
  CSS layout grids use responsive breakpoints (`Dashboard.css`, `AdminPage.css`), `/admin` swaps wide tables (`>= 992px`) to mobile cards (`< 992px`) and drawer navigation (`< 1024px`), `.material-symbols-outlined` icons carry explicit `1em × 1em` clipping (`src/index.css`), and automated CDP tests verify 0px horizontal overflow across 10 viewports (`320px` to `2560px`) in light and dark modes.
- **Q4: How do you test edge cases without manual clicking?**  
  Zero-dependency Node.js scripts in `tests/` drive headless Google Chrome and Microsoft Edge via Chrome DevTools Protocol against built `vite preview` bundles (`regression.mjs` with 31 assertions and `phase8-suite.mjs` with 52 assertions).
- **Q5: What happens when a seller marks an item Sold after buyers already saved or added it to Cart?**  
  Public visibility filters remove Sold items from public search/details (`"Listing Not Found"` for other users), while the owner can still toggle `"Mark as Available"` (relist) or `"Delete"`. Buyer `Saved` and `Cart` contexts automatically prune unavailable items and post a clear account-isolated reconciliation notice (`CartContext.jsx` / `SavedPage.jsx`).
