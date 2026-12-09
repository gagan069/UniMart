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
- **Full-Stack Architecture (`src/api/` + `backend/` + `database/`)**: Standard builds run **Backend Mode** against the Java 21 `HttpServer` + MySQL 8.0 service (`V001`–`V007`: `/api/auth/*`, `/api/listings/*`, `/api/admin/*`, `/api/wishlist/*`, `/api/notifications/*`, and native persistent messaging `/api/conversations/*`), with React chat (`ChatContext.jsx`, `chatHelpers.js`, `ChatModal.jsx`, `chatMapper.js`) connected via adaptive REST polling, while `VITE_DEMO_MODE=true` (`--mode demo`) preserves the offline `localStorage` simulation (`listingsDemoApi.js`, `db.js`, `mockUsers.js`) for single-command UI demos. See [EVALUATION_READINESS.md](EVALUATION_READINESS.md) for deployment readiness and database/upload maintenance.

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

**Q1: How is real backend authentication, marketplace, moderation, and messaging implemented vs demo accounts?**
  In **Backend Mode (M3–M7)**, standard builds connect to the Java `HttpServer` + MySQL 8.0 layer (`V001`–`V007`): passwords use salted `PBKDF2WithHmacSHA256` (`600,000` iterations), sessions use 32-byte opaque random tokens hashed in MySQL `sessions` inside `HttpOnly; SameSite=Lax` cookies, OTP challenges use keyed `HMAC-SHA256`, listings/photos/pending-edits/wishlist/notifications use parameterized JDBC transactions (`SELECT ... FOR UPDATE`) with integer `version` concurrency control (`409` conflict protection), and `users.role` is queried live from MySQL. Multi-condition search normalizes `condition` and `conditions` query aliases uniformly (`ListingHandlers.parseQueryParams`), and `wishlistSlice.js` uses `mutationVersion` + strict `activeOpId` guards against same-account fetch races. Native buyer-seller messaging (**M5–M7**, [MESSAGING_ARCHITECTURE.md](MESSAGING_ARCHITECTURE.md)) adds `conversations`, `messages`, and `message_reactions` (`V006` + `V007` single-reaction `PRIMARY KEY (message_id, user_id)`), `listings -> conversations` (`FOR UPDATE OF c` row-scoped locking), monotonic per-conversation `conversation_seq` polling cursors, `(conversation_id, sender_id, client_message_id)` idempotency, participant-only `404` non-disclosure, adaptive sequential REST polling (`2s`/`5s`/`12s`, paused when hidden, `pollCycleIdRef` ownership token, `Retry-After` backoff, `reconcileSendOutcomeInThread` send-vs-history isolation, incorporated-only `latestIncomingSeq` read cursors, rotating `>100` older-message reaction checks, explicit `set`/`remove` atomic reactions with poll epoch guards, account-epoch guards, and `MeetupReviewModal` live price/availability checks). Demo accounts (`SEEDED_USERS`, `?as=`) run **strictly** inside `VITE_DEMO_MODE=true` builds; live SMTP email delivery and Google OAuth remain honestly disabled until configured.
- **Q2: Why did you split `CartContext` and `ChatContext` out of Redux while keeping `listings` and `wishlist` in Redux?**  
  Catalog moderation involves multi-action async thunks and cross-component derived selectors (`createSelector` filtering by user/role/status), which fits Redux Toolkit cleanly. Cart reconciliation, editable inquiry drafts, theme preference, and auth context are session-scoped concerns cleanly isolated inside lightweight React Context providers.
- **Q3: How do you ensure responsive design doesn't overflow on narrow screens (e.g., 320px)?**  
  CSS layout grids use responsive breakpoints (`Dashboard.css`, `AdminPage.css`), `/admin` swaps wide tables (`>= 992px`) to mobile cards (`< 992px`) and drawer navigation (`< 1024px`), `.material-symbols-outlined` icons carry explicit `1em × 1em` clipping (`src/index.css`), and automated CDP tests verify 0px horizontal overflow across 10 viewports (`320px` to `2560px`) in light and dark modes.
- **Q4: How do you test edge cases without manual clicking?**  
  Zero-dependency Node.js scripts in `tests/` run JUnit/MySQL integration checks plus headless Chrome and Microsoft Edge CDP suites covering Backend Mode authentication (`m3-auth-backend.mjs`), marketplace & moderation (`m43-marketplace-backend.mjs`), persistent messaging (`m6-chat-backend.mjs`), M7 race/concurrency hardening (`m7-unit-race.mjs`, `m7-hardening-audit.mjs`), and Demo Mode UI regression (`regression.mjs`, `phase8-suite.mjs`). See [tests/README.md](../tests/README.md).
- **Q5: What happens when a seller marks an item Sold after buyers already saved or added it to Cart?**  
  Public visibility filters remove Sold items from public search/details (`"Listing Not Found"` for other users), while the owner can still toggle `"Mark as Available"` (relist) or `"Delete"`. Buyer `Saved` and `Cart` contexts automatically prune unavailable items and post a clear account-isolated reconciliation notice (`CartContext.jsx` / `SavedPage.jsx`).
