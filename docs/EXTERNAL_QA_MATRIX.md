# UNIMART — Phase 8.1 External QA Issue Matrix

Tracking resolution of all **56 numbered findings** from `UNIMART failed test report.pdf` (Dec 7, 2026) executed against baseline commit `ac7129be78eb5505dc6c2d18158433e975628a79` on branch `final-evaluation`.

---

## 1. PDF Test Count Reconciliation

Page 1 headline states **"105 of 150 checks failed"** covering **56 distinct issues** (7 Critical, 13 High, 18 Medium, 18 Low).

Summing Page 14's per-area breakdown table directly:

| Area | Passed | Failed | Row Total |
| :--- | :---: | :---: | :---: |
| Login and accounts | 7 | 23 | 30 |
| Security | 4 | 7 | 11 |
| Listings and selling | 9 | 17 | 26 |
| Admin | 2 | 7 | 9 |
| Cart and saved items | 6 | 1 | 7 |
| Chat | 1 | 6 | 7 |
| Search and filters | 5 | 9 | 14 |
| Bad data and blocked networks | 3 | 5 | 8 |
| Layout | 2 | 1 | 3 |
| Accessibility | 4 | 24 | 28 |
| Performance | 1 | 2 | 3 |
| Code and hosting | 1 | 3 | 4 |
| **Sum** | **45** | **105** | **150** |

The Page 14 table sums (`45 passed`, `105 failed`, `150 total`) match the Page 1 headline and Page 14 subheading exactly.

---

## 2. Full 56-Issue Resolution Matrix

Status legend:
- **Fixed (Phase 8.1 / M3–M3.1)**: Resolved and verified in the codebase.
- **Scoped / Documented**: Resolved at current architecture boundary and clearly documented while awaiting server configuration (`SMTP_*` / `GOOGLE_CLIENT_ID`).
- **Deferred (M4 / M5–M6 / M7)**: Out of current M3.1 scope; assigned to upcoming full-stack phases.

| # | Severity | Issue Summary | Status | Phase / Resolution Notes |
| :---: | :---: | :--- | :---: | :--- |
| 1 | Critical | Students can publish their own unapproved listings via Sold/Available toggle | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue1_moderationBypassBlocked` proves `/sold`, `/relist`, and `PATCH status` fail on `pending`/`rejected` listings (`409`/`403`). `ListingLifecyclePolicy` & DB checks enforce valid prior approval. |
| 2 | Critical | `/?as=admin` grants admin access with no password in production builds | **Fixed** | `src/lib/demoMode.js` (`VITE_DEMO_MODE === 'true'`) gates `resolveUserFromQuery` (`AuthContext.jsx`) and demo tooling; ordinary `npm run build` ignores `?as=`. |
| 3 | Critical | Two-word searches lose typed spaces (`"room spray"` -> `"roomspray"`) | **Fixed** | `Dashboard.jsx` keeps local raw search text while syncing trimmed URL `q` via `useSearchParams` functional updater. |
| 4 | Critical | Password reset does not persist real server password | **Fixed (M3 / M3.1)** *(SMTP env pending)* | Java `/api/auth/password/forgot` + `/api/auth/password/reset` update MySQL `password_hash` (PBKDF2-HMAC-SHA256 `600k`) using HMAC-SHA256 single-use OTPs and revoke all sessions; returns `503 EMAIL_DELIVERY_UNCONFIGURED` when `SMTP_*` is unset. |
| 5 | Critical | Google sign-in accepts non-college Gmail and leaks `password_hash` | **Fixed** | `LoginPage.jsx` & `authApi.upsertGoogleUser` enforce `@chitkara.edu.in` and strip both `password` and `password_hash`. |
| 6 | Critical | Chat messages never reach another user across accounts/devices | **Fixed (Demo + M5–M6 End-to-End Verified)** | **M5–M6** integrate native Java/MySQL messaging (`V006`, `ConversationDao`, `MessageDao`, `/api/conversations*`) with React `ChatContext.jsx` / `ChatModal.jsx` adaptive REST polling; verified end-to-end across independent Chrome & Edge buyer/seller sessions (`tests/m6-chat-backend.mjs` & `MessagingIntegrationTest`). |
| 7 | Critical | Passwords and roles sit in browser `localStorage` | **Fixed (M3)** | Ordinary builds use MySQL `PBKDF2WithHmacSHA256` + `HttpOnly; SameSite=Lax` sessions with zero client-side role or token storage (`mockUsers` & `?as=` gated strictly to `--mode demo`). |
| 8 | High | Chat message sent after page reload disappears | **Fixed (Demo + M5–M6 End-to-End Verified)** | Demo Mode reload persistence fixed in `ChatContext.jsx`. **M5–M6** persist messages in MySQL (`V006`) across full browser page reloads (`tests/m6-chat-backend.mjs`) and Java server restarts (`MessagingIntegrationTest`). |
| 9 | High | `+ Cart` button slides off screen on 390px phone sticky bar | **Fixed** | `ListingDetailsPage.css` defines `.unimart-detail-mobile-sticky-bar .min-w-0 { min-width: 0; flex: 1 1 auto; }`. |
| 10 | High | Photos are lost silently when browser storage quota is full | **Fixed (Demo + M4.2 Backend Verified)** | `ListingIntegrationTest` & `ModerationIntegrationTest.reproducesIssue10_53AndProposedPhotoLifecycle` verify SQL rollback + compensating `StagedPhotoBatch`/`promotedLiveFiles` cleanup with zero partial DB/disk state. |
| 11 | High | Approving an old edit undoes a newer price change | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue11And34_independentLivePricePreservedAcrossProposalApproval` verifies `listing_pending_edits` excludes price snapshots and preserves live `₹900` price when approving title edits. |
| 12 | High | A second edit on a pending-edit listing wipes the first edit | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue12_repeatedPendingEditsMergeAndPreserveEarlierChanges` merges subsequent edits onto existing proposal fields, increments `proposal_version`, and applies both on approval. |
| 13 | High | Approving pending edit on a sold listing sets status back to approved | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue13AndSoldRelistPolicy_soldListingNotReactivatedByEditApproval` proves `ListingLifecyclePolicy.statusAfterPendingEditApproval` keeps `sold` listings `sold` and off public browse. |
| 14 | High | Category dropdown does nothing on listing detail & Saved pages | **Fixed** | Removed conflicting double `onSearchSubmit` call from `Navbar.jsx` `<select>` `onChange`. |
| 15 | High | A listing with missing/null price crashes card/page render | **Fixed (UI + M4.1 Backend `NOT NULL` / `CHECK`)** | `V003` enforces `price DECIMAL(10,2) NOT NULL CHECK (price >= 1.00 AND price <= 100000.00)` alongside UI `formatListingPrice` / `hasValidListingPrice` guards. |
| 16 | High | Chat draft moves across seller threads | **Fixed (Demo + M5–M6 End-to-End Verified)** | `ChatContext.jsx` scopes editable drafts per account (`backend_<id>`) and authoritative conversation ID (`draftsByConvId`) with verified multi-conversation switching in `tests/m6-chat-backend.mjs`. |
| 17 | High | Admin can approve/reject content mutated after inspector opened | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue17AndConcurrentAdminRaces` verifies `expectedListingVersion` + `expectedProposalVersion` `FOR UPDATE` locks reject stale or racing decisions with `409 STALE_REVIEW_VERSION`. |
| 18 | High | Homepage loads 6.8 MB of full-resolution photos | **Fixed (Demo + M4.1–M4.3 Backend Verified)** | Demo homepage cards use 600px WebP thumbnails (`src/assets/products/thumbs/*.webp`); backend `PhotoStorageService` serves `<= 600px` JPEG thumbnails via `?variant=thumb`, mapped directly onto `ListingCard` by `listingMapper.js`. |
| 19 | High | Anyone can register another person's `@chitkara.edu.in` email without server OTP | **Fixed (M3 / M3.1)** *(SMTP env pending)* | Server issues HMAC-SHA256 email verification OTPs, blocks login (`403 EMAIL_NOT_VERIFIED`) until verified, never overwrites verified accounts, and reclaims stale unverified reservations after 15 minutes. |
| 20 | High | Logo / Landing button leads signed-in users to silent logout | **Fixed** | `Navbar.jsx` logo navigates to `/`; `"Landing Page"` hidden when signed in; `LoginPage.jsx` `"Back to Marketplace"` preserves active session. |
| 21 | Medium | Logging out in one tab leaves other tabs signed in | **Fixed** | `AuthContext.jsx` subscribes to `window` `storage` events on `unimart_active_session_user_v1`. |
| 22 | Medium | Concurrent tabs overwrite cart items | **Fixed** | `CartContext.jsx` reads fresh `readPersistedCart` before writes and subscribes to cross-tab `storage` events. |
| 23 | Medium | Half-filled Sell form closes without warning | **Fixed** | `SellListingModal.jsx` detects unsaved changes (`isDirty`) and prompts inline (`Keep Editing` / `Discard`) before closing. |
| 24 | Medium | Photo dropzone cannot be activated via keyboard | **Fixed** | `Step2Photos.jsx` uses native `<button type="button">` for the upload dropzone. |
| 25 | Medium | Tab key escapes open modal dialogs | **Fixed** | Created reusable `src/hooks/useFocusTrap.js` and applied across Sell, Login/Forgot, Chat, Meetup Review, Campus Info, Marketplace Mobile Filter, and Admin modals. |
| 26 | Medium | Picking category suggestion keeps stale search text or clobbers URL params | **Fixed** | `Dashboard.jsx` syncs `updateBrowseState` atomically via `latestParamsStrRef` (preventing React Router synchronous `setSearchParams` overwrites when `setSearchQuery('')` + `setSelectedCategory(catId)` run together); verified in `external-qa-suite.mjs`. |
| 27 | Medium | Layout/icons break if `cdn.jsdelivr.net` or Google Fonts are blocked | **Fixed** | Installed and imported `bootstrap@5.3.3` & `material-symbols@0.50.0` locally in `src/main.jsx`; removed Bootstrap/Material CDN `<link>` tags from `index.html`. |
| 28 | Medium | `"Reset demo data"` leaves carts, notifications, and chat history behind | **Fixed** | `db.js` `resetDatabase()` clears `unimart_chat_conversations_*`, `unimart_cart_*`, and `unimart_notifications_*` and broadcasts `unimart:database-reset`. |
| 29 | Medium | Registration accepts malformed emails, symbols in student IDs, blank passwords, or reserved admin names | **Fixed (M3 + M4.1 Backend Auth)** | Backend `AuthValidator` + `AuthGuard.requireVerified` + session-derived `ListingService` identity eliminate client-supplied user/seller identity spoofing on API writes. |
| 30 | Medium | Removing listing as Admin sends seller no alert | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationDao` writes `'listing_approved'`, `'listing_rejected'`, `'pending_edit_approved'`, `'pending_edit_rejected'`, and `'listing_removed'` notifications atomically in the moderation transaction; `reproducesIssue30_*` verifies seller delivery and cross-user isolation. |
| 31 | Medium | No rate limiting on login / OTP attempts | **Fixed (M3 / M3.1)** | Java `RateLimiter` returns HTTP `429` + `Retry-After` before PBKDF2 hashing; `ChallengeDao` enforces max `5` attempts and `60`-second resend cooldowns. |
| 32 | Medium | Google users' listings display `"Campus Student"` instead of profile name | **Fixed** | `authApi.upsertGoogleUser` stores Google profile metadata in `unimart_db_users_v6` for seller attribution. |
| 33 | Medium | Old chat messages always display `"Today"` | **Fixed (Demo + M5–M6 End-to-End Verified)** | Backend stores server-generated `TIMESTAMP(3)` `created_at` and monotonic `conversation_seq` (`MessagingIntegrationTest`); **M6** `chatMapper.js` formats server `createdAt` into accurate local dates (`Today`, `Yesterday`, calendar date) cleanly. |
| 34 | Medium | Viva guide contradicts price-only auto-publish rule | **Fixed (Docs + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue11And34_*` verifies whole-rupee live price PATCH works cleanly while fractional/inverted-MRP prices fail and old proposals never revert price. |
| 35 | Medium | Accessibility (`axe-core`) WCAG violations across screens | **Fixed** | Added `role="combobox"` + `aria-activedescendant`, fixed `role="list"` on button groups (`ProductImageGallery`, `AdminListingInspector`), added `role="img"` on `.adm-distribution-bar`, darkened muted/strikethrough/dark-mode skip button colors. |
| 36 | Medium | Selecting >4 photos silently drops excess files | **Fixed (UI + M4.1 Backend `CHECK` & `400`)** | Backend `ListingValidator`/`PhotoStorageService` rejects `> 4` photos (`400 TOO_MANY_PHOTOS`) backed by `V003` `CHECK (display_order >= 0 AND display_order < 4)` alongside existing `useListingForm.js` UI count feedback (`#36`). |
| 37 | Medium | iPhone `.heic` / `.heif` images refused | **Deferred / Documented** | Kept explicit lightweight image validation (`JPG`/`PNG`/`WebP`) without heavy browser `heic2any` WASM bundle or native HEIF codecs; backend `PhotoStorageService` enforces `JPEG`/`PNG`/`WebP` signatures. |
| 38 | Medium | Deep links (`/listing/1`) 404 on static hosts on reload | **Fixed** | Added `public/_redirects` and `vercel.json` SPA rewrites (excluding `/api/*`). |
| 39 | Low | Unticked `"Remember me"` still persists across restarts | **Fixed** | `authApi.setCurrentUser` & `AuthContext.jsx` store in `sessionStorage` when unchecked (`remember = false`). |
| 40 | Low | Incorrect Student B email (`priya1042...`) in `README.md` & `DEMO_GUIDE.md` | **Fixed** | Corrected both docs to `priya.k@chitkara.edu.in`. |
| 41 | Low | `?as=` query parameter ignored when another user is signed in | **Fixed** | `AuthContext.jsx` prioritizes explicit `?as=` before stored session when `IS_DEMO_MODE` is enabled. |
| 42 | Low | Homepage hero banner spotlight prices hardcoded (`₹250`, `₹199`, `₹450`) | **Fixed** | `Dashboard.jsx` derives category minimum prices dynamically from visible active listings. |
| 43 | Low | Fractional prices (`₹0.01`, `₹99.999`) accepted in Sell form | **Fixed (UI + M4.2 Whole-Rupee Verified)** | Backend `ListingValidator.parseMoney` rejects fractional values (`scale > 0`, e.g. `500.50`, `99.999`) and enforces whole rupees `₹1..₹1,00,000` consistently across all M4.1/M4.2 endpoints (`ListingValidationAndPhotoTest`). |
| 44 | Low | MRP lower than selling price silently dropped without validation error | **Fixed (UI + M4.1 Backend `CHECK`)** | Backend `ListingValidator.validateOriginalPrice` + `V003` `CHECK (original_price > price AND original_price <= 200000.00)` reject invalid MRP; UI shows live Step 1 feedback. |
| 45 | Low | Punctuation-only titles (`"!!!!!!!!"`) accepted | **Fixed (Backend + Frontend M4.3 Verified)** | Both backend `ListingValidator.validateTitle` and frontend `useListingForm.js` require `2..80` chars, `>= 2` alphanumeric chars, and `>= 1` letter (`"PS5"`, `"M2"`, `"3M"` accepted; `"!!!!!!!!"` and `"123"` rejected). |
| 46 | Low | Duplicate listing title creation gives no warning | **Fixed** | `Step1Details.jsx` displays a duplicate-title notice when the seller already owns an active matching listing. |
| 47 | Low | Chat messages have no character length limit | **Fixed (Demo + M5–M6 End-to-End Verified)** | `ChatModal.jsx` (`maxLength={1000}`) & `ChatContext.jsx` enforce client UI bounds alongside server-side `MessagingValidator` (`1..1000` chars) and MySQL `CHECK (CHAR_LENGTH(TRIM(body)) >= 1 AND CHAR_LENGTH(body) <= 1000)`. |
| 48 | Low | Search matches internal `status` field and mid-word substrings (`"art"` matching `"starter"`) | **Fixed (Demo + Backend Word-Prefix SQL Verified)** | Demo `listingUtils.js` uses word-prefix matching without `item.status`. Backend `ListingDao.findPublicListings` excludes `status`, escapes SQL `LIKE` wildcards, applies MySQL `REGEXP_LIKE` word-prefix boundaries `(^\|[^a-z0-9])<term>` for alphanumeric tokens (`ListingIntegrationTest`, `external-qa-suite.mjs`), and serves debounced URL/abort-controlled queries from `Dashboard.jsx`. |
| 49 | Low | Static `<title>`, no homepage `<h1>`, and no skip-to-content link | **Fixed** | Dynamic `document.title` on all pages, homepage banner uses `<h1>`, and `.unimart-skip-link` added in `Navbar.jsx` targeting `#main-content`. |
| 50 | Low | Missing Open Graph & meta description tags in `index.html` | **Fixed** | Added `<meta name="description">`, `og:title`, `og:description`, `og:image` (`/og-image.jpg`), and `og:type` to `index.html`, verified HTTP `200` on `public/og-image.jpg`. |
| 51 | Low | Login inputs lack linked `htmlFor`/`id` and `autoComplete` | **Fixed** | Linked all login, registration, and recovery inputs with unique IDs, `htmlFor`, and `autoComplete` hints. |
| 52 | Low | Filter panel renders duplicate desktop/mobile form DOM with repeating IDs | **Fixed** | `MarketplaceFilters.jsx` uses React `useId()` and mounts only the active viewport dialog (`!isMobileViewport` vs `isMobileViewport`). |
| 53 | Low | Deleting a listing leaves orphaned `listing_pending_edits` & `wishlist` rows | **Fixed (Demo + M4.2 Backend Verified)** | `ModerationIntegrationTest.reproducesIssue10_53AndProposedPhotoLifecycle` verifies soft delete & admin removal mark active `listing_pending_edits` `'invalidated'`, delete orphaned `pending/` files, and block stale proposal approval (`409 LISTING_ALREADY_REMOVED`). |
| 54 | Low | Damaged/forged session or `window.resetUniMartDemoData` active in production | **Fixed** | `AuthContext.jsx` validates session schema & user-table membership on load; `window.resetUniMartDemoData` gated behind `IS_DEMO_MODE`. |
| 55 | Low | Forgot password reveals registered account existence | **Fixed (M3 / M3.1)** | `/api/auth/password/forgot` returns a uniform generic `200` message regardless of email existence when SMTP is configured (and `503` when SMTP is unconfigured without leaking emails). |
| 56 | Low | Multi-user live catalog updates & server-enforced seller/admin policies | **Fixed (M4.1–M4.3 End-to-End Verified)** | M4.1–M4.3 deliver `V003`–`V005` MySQL schemas, server-enforced moderation/lifecycle/proposals/wishlist/notifications, React/Redux/Context integration, and passing Chrome/Edge multi-user E2E verification (`tests/m43-marketplace-backend.mjs`). |

---

## M7 Final Verification Ledger & Historical 150-Check PDF Audit

The historical external QA report (`UNIMART failed test report.pdf`, Dec 7, 2026) recorded **150 total checks (45 passed, 105 failed, 56 tracked issues)** prior to M1–M7 remediation. Every numbered issue (`#1`–`#56`) and Page 14 category check has been audited directly against the current `V007` Backend Mode (`unimart_test`), Demo Mode, and `index.html` / Java / React sources:

| Check Group / Issue Scope | Mode & Prerequisite | Verification Method / Suite | Final Status | Remaining Limitation / Evidence |
| :--- | :--- | :--- | :--- | :--- |
| Issues `#1`, `#2`, `#4`, `#19`, `#20`, `#21`, `#29`, `#31`, `#39`, `#40`, `#41`, `#51`, `#54`, `#55` (Auth, OTP, Sessions, CSRF, Cross-Tab Logout, Validation) | Backend Mode (`unimart_test`, `V007`) + Demo Mode | `AuthServiceTest`, `AuthCookieAndLoginTest`, `AuthIntegrationTest`, `m3-auth-backend.mjs` (Chrome & Edge), Chromium CDP 56-issue audit | **Passed** | Live SMTP OTP verification & password recovery work with owner `backend/.env` (`503` when unset). Visiting `/login` while signed in keeps `"Back to Marketplace"` accessible (for guest/switch/accessibility routes) without logging out. |
| Issues `#5`, `#32` (Google OAuth Sign-In) | `GOOGLE_CLIENT_ID` + `VITE_GOOGLE_CLIENT_ID` | `AuthIntegrationTest` (`501 GOOGLE_AUTH_UNCONFIGURED`), `GoogleTokenVerifier.java`, Demo Mode `authApi.upsertGoogleUser` | **Configuration-blocked** | University domain restriction (`@chitkara.edu.in`) and credential stripping are enforced in code; live Google OAuth token verification awaits production `GOOGLE_CLIENT_ID`. |
| Issues `#6`, `#8`, `#16`, `#33`, `#47` (Persistent Chat, Idempotency, Single Reaction/User, Drafts, Receipts, Dates, 1k Limit) | Backend Mode (`unimart_test`, `V007`) + Demo Mode | `MessagingValidatorTest`, `MessagingIntegrationTest`, `m6-chat-backend.mjs` (Chrome & Edge), `m7-hardening-audit.mjs` (Chrome & Edge), Chromium CDP 56-issue audit | **Passed** | Cross-user delivery uses adaptive REST polling (`2s`/`5s`/`12s`, paused when hidden); reaction polling syncs the latest 100 messages plus rotating 100-message older chunks when >100 messages are loaded. |
| Issues `#7`, `#9`–`#15`, `#17`, `#18`, `#22`–`#28`, `#30`, `#34`, `#36`, `#38`, `#42`–`#46`, `#52`, `#53`, `#56` (Marketplace, Moderation, Photos, Cart, Wishlist, 45-Tab Traps, CDN-Free UI) | Backend Mode (`unimart_test`, `V007`) + Demo Mode | `ListingValidationAndPhotoTest`, `ListingIntegrationTest`, `ModerationIntegrationTest`, `WishlistIntegrationTest`, `m43-marketplace-backend.mjs` (Chrome & Edge), `external-qa-suite.mjs` (Chrome & Edge), Chromium CDP 56-issue audit | **Passed** | Browser Campus Cart remains browser-local (`localStorage` + backend availability reconciliation on load) with no payment/checkout integration. Note `#27`: `index.html` retains an optional `<link>` to Google Fonts (system font fallback renders cleanly if blocked); Bootstrap and Material Symbols are bundled locally. |
| Issue `#48` & Page 14 Perf (`<100ms` search, `approved` exclusion, `"art"` vs `"Arduino"`) | Backend Mode (`unimart_test`, `V007`) + Demo Mode (`1,000` synthetic items) | `ListingIntegrationTest`, `external-qa-suite.mjs`, Chromium CDP perf audit | **Passed (Typo fuzzy match excluded)** | Server SQL `REGEXP_LIKE` word-prefix search and client prefix filter execute in `<20ms`, exclude `status` tokens, and exclude mid-word substrings (`"art"` -> excludes `"Arduino"`). Intentional boundary: phonetic/fuzzy typos such as `"calculater"` are not auto-corrected without adding Levenshtein/fuzzy search. |
| Issues `#35`, `#49`, `#50` (WCAG `axe-core`, H1, Skip Link, Dynamic Title, Meta & `og:image`) | Backend Mode + Demo Mode | `external-qa-suite.mjs` (Chrome & Edge `axe-core`), `m3-auth-backend.mjs`, `m6-chat-backend.mjs`, `npm run lint` | **Passed** | `axe-core` WCAG 2.1 AA reports `0` violations across audited routes in light & dark themes; `/og-image.jpg` serves HTTP `200`. Safari/Firefox desktop/iOS browsers were not tested locally. |
| Issue `#37` (iPhone `.heic` / `.heif` photo upload) | Backend & Frontend upload validation | Code & policy audit (`PhotoStorageService.java`, `imageCompressor.js`) | **Intentionally Excluded** | Refused cleanly with user guidance (`JPG`/`PNG`/`WebP` supported; avoids multi-MB browser WASM `heic2any` decoder or native HEIF codecs). |
