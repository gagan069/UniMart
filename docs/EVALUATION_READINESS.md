# UniMart M7.1–M7.2 Evaluation Readiness & Technical Architecture Inventory

This document serves as the verified baseline architecture inventory, configuration reference, deployment readiness review, and evaluation runbook for UniMart (`V007`, React 19 + Java 21 `HttpServer` + MySQL 8.0).

---

## 1. Architecture & Component Map

### Frontend Routes & Mode Boundaries (`src/App.jsx`, `src/lib/demoMode.js`)
- `/` (`Dashboard.jsx`) — Public approved catalog, multi-condition server/local filters, keyword autocomplete, pagination, card wishlist/cart/chat actions.
- `/login`, `/register` (`LoginPage.jsx`) — Account sign-in, `@chitkara.edu.in` registration + OTP verification, forgot-password reset, honest `503`/`501` handling when external SMTP/Google OAuth are unconfigured (or Demo Mode `?as=` & quick-fill ONLY when `VITE_DEMO_MODE=true`).
- `/listing/:id` (`ListingDetailsPage.jsx`) — Approved listing gallery & lightbox, owner management (`Sold`/`Relist`/`Edit`/`Delete`), guest auth intent capture & replay.
- `/saved` (`SavedPage.jsx`) — Authenticated student wishlist + unavailable masked item reconciliation + quick Cart & Chat.
- `/admin` (`AdminPage.jsx`) — Strictly admin-only Moderation Review Center (`Pending`/`Approved`/`Rejected`/`Sold` queues, staged edit diffs via `AdminEditDiffViewer.jsx` & `AdminListingInspector.jsx`).
- `*` (`NotFound.jsx`) — Theme-aware SPA 404 recovery inside `<ErrorBoundary>`.

### React State Layer (`src/store/` + `src/context/`)
- **Redux Toolkit (`src/store/slices/`)**:
  - `listingsSlice.js` — Catalog pagination, owner listings, admin moderation thunks, live whole-rupee price PATCH, staged proposal submissions, and `409 STALE_REVIEW_VERSION` conflict handling.
  - `wishlistSlice.js` — Persistent MySQL wishlist sync guarded by `accountEpoch`, `loadedUserId`, strict `pendingOpByListingId` request matching, and `mutationVersion` / `recentOpsById` same-account fetch reconciliation.
  - `selectors.js` — Memoized `createSelector` role/status visibility filters.
- **Context API (`src/context/`)**:
  - `AuthContext.jsx` (`authContextState.js`) — Authoritative `/api/auth/session` hydration (`HttpOnly` cookies) and cross-tab sync via `BroadcastChannel` + `storage` events.
  - `CartContext.jsx` (`cartContextState.js`) — Browser-local account-scoped meetup cart (`demo_<id>` / `backend_<id>`), live listing price/availability reconciliation, and persistent `/api/notifications` integration.
  - `ChatContext.jsx` + `chatHelpers.js` (`chatContextState.js`) — Persistent `/api/conversations*` REST messaging (`chatApi.js`, `chatMapper.js`), sequential adaptive polling (`2s` active thread, `5s` inbox, `12s` minimized/closed, hidden-tab pause, `pollCycleIdRef` ownership token, `accountEpochRef` isolation, `Retry-After`/exponential backoff), contiguous `afterSeq` catch-up, rotating `>100` reaction refresh, scroll-preserving `beforeSeq` pagination, idempotent `clientMessageId` retries, and local conversation-scoped drafts.
  - `ThemeContext.jsx` (`themeContextState.js`) — Light/dark `data-theme` persistence.

### Java Backend Architecture (`backend/src/main/java/com/unimart/`)
- **Server & Routing**: `Main.java` (embedded JDK `HttpServer` + bounded `ThreadPoolExecutor` core `4`, max `16`, queue `128`), `ApiRouter.java`, `ApiException.java`, `JsonUtil.java`.
- **Security & Auth (`com.unimart.auth`)**: `AuthGuard.java`, `CsrfGuard.java`, `RateLimiter.java`, `PasswordHasher.java` (`PBKDF2WithHmacSHA256`, `600,000` iterations), `TokenCrypto.java` (SHA-256 session tokens + keyed `HmacSHA256` OTP challenges), `AuthValidator.java`, `AuthService.java`, `SmtpEmailSender.java`, `UnavailableEmailSender.java`, `GoogleTokenVerifier.java`.
- **Services (`com.unimart.marketplace`, `com.unimart.messaging`)**: `ListingService.java`, `ListingValidator.java`, `ListingCatalog.java`, `ListingLifecyclePolicy.java`, `PhotoStorageService.java`, `ModerationService.java`, `NotificationService.java`, `WishlistService.java`, `MessagingService.java`, `MessagingValidator.java`.
- **HTTP Handlers (`com.unimart.http`)**: `HealthHandlers.java`, `AuthHandlers.java`, `ListingHandlers.java`, `AdminModerationHandlers.java`, `NotificationHandlers.java`, `WishlistHandlers.java`, `MessagingHandlers.java`.
- **DAOs & DB (`com.unimart.dao`, `com.unimart.db`)**: `DatabaseManager.java`, `DatabaseReadiness.java`, `UserDao.java`, `SessionDao.java`, `ChallengeDao.java`, `ListingDao.java`, `ModerationDao.java`, `NotificationDao.java`, `WishlistDao.java`, `ConversationDao.java`, `MessageDao.java`.

### MySQL `V007` Schema Summary (`13` Tables)
`users` (`V001`), `schema_migrations` (`V001`), `sessions` (`V002`), `auth_challenges` (`V002`), `listings` (`V003` + `V004`), `listing_photos` (`V003`), `listing_pending_edits` (`V004`), `listing_pending_edit_photos` (`V004`), `notifications` (`V004`), `wishlist` (`V005`), `conversations` (`V006`), `messages` (`V006`), `message_reactions` (`V006` + `V007` enforcing `PRIMARY KEY (message_id, user_id)`).
All runtime DB connections run under the least-privilege `unimart_app` account holding strictly DML privileges (`SELECT, INSERT, UPDATE, DELETE` — zero DDL privileges).

---

## 2. Environment & External Auth Configuration

Copy `backend/.env.example` into gitignored `backend/.env` or export process environment variables:

| Variable Group | Variables | Local Development Default / Status | Production Requirement |
|---|---|---|---|
| **HTTP Server** | `APP_HOST`, `APP_PORT` | `127.0.0.1:8080` | Bind reverse-proxy origin, configure HTTPS |
| **MySQL DB** | `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Local `unimart` (`unimart_app`, DML only) | Strong secret, separate schema admin for migrations |
| **Challenges** | `AUTH_CHALLENGE_SECRET` | `>= 32`-byte Base64 HMAC secret (required) | Secret >= 32 bytes random key |
| **Cookies/CORS** | `AUTH_COOKIE_NAME`, `AUTH_COOKIE_SECURE`, `AUTH_ALLOWED_ORIGINS` | `false` allowed only on loopback HTTP | **`AUTH_COOKIE_SECURE=true` enforced for HTTPS/non-loopback** |
| **Session TTL** | `AUTH_DEFAULT_SESSION_HOURS`, `AUTH_REMEMBER_SESSION_DAYS` | `24` hours / `30` days | Configure per institutional session policy |
| **Upload Storage** | `UPLOAD_DIR` | Gitignored `backend/uploads` (`listings/`, `thumbs/`, `pending/`) | Persistent volume outside web root |
| **SMTP** | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_STARTTLS` | `587` + `STARTTLS=true` (`smtp.gmail.com` App Password in gitignored `backend/.env` when enabled; `503` when unset) | Configure verified institution/App-Password relay with TLS |
| **Google SSO (Blocked locally)** | `GOOGLE_CLIENT_ID`, `VITE_GOOGLE_CLIENT_ID` | Unset -> `POST /api/auth/google` returns `501 GOOGLE_AUTH_UNCONFIGURED` honestly | Supply valid Google Web Client ID restricted to `@chitkara.edu.in` |

---

## 3. Safe Demonstration Account Provisioning (`AdminProvisionCli`)

When demonstrating UniMart locally without external SMTP credentials, never seed hardcoded passwords in SQL or versioned files and never pass `--password` on CLI flags:

```powershell
cd backend
$env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"

# Provision Development Admin, Student Seller, and Student Buyer interactively
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role admin --email dev.admin@chitkara.edu.in --name "Dev Campus Admin" --student-id ADMIN-001
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role student --email dev.seller@chitkara.edu.in --name "Dev Student Seller" --student-id 2110999001
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role student --email dev.buyer@chitkara.edu.in --name "Dev Student Buyer" --student-id 2110999002
```

Listings can then be submitted through the real UI (`SellListingModal`) by the seller, approved by the administrator on `/admin`, and messaged live between independent browser profiles (`dev.buyer` and `dev.seller`). Never reuse real student credentials or copy `unimart_test` fixtures into `unimart`.

---

## 4. Deployment Readiness Assessment

1. **Same-Origin Cookie & API Routing**: `Chat`, auth, wishlist, and moderation all use `credentials: 'same-origin'` with `HttpOnly; SameSite=Lax` cookies and custom `X-Requested-With: UniMart` headers. Any deployed reverse proxy (Nginx, Caddy, Cloudflare, ALB) must terminate HTTPS on a single site origin and proxy `/api/*` to Java `HttpServer` (`127.0.0.1:8080`).
2. **SPA Fallback vs `/api/*`**:
   - [vercel.json](../vercel.json) already excludes `/api/` from the SPA rewrite via `"source": "/((?!api/).*)"`.
   - [public/_redirects](../public/_redirects) (`/* /index.html 200`) suits pure static Netlify SPAs when `/api/*` sits behind a preceding edge rule or external reverse proxy; in standalone Netlify/Nginx hosting, ensure `/api/*` proxies to the Java backend before applying SPA `index.html` fallback.
3. **Persistence Requirements**: Maintain scheduled backups of MySQL `unimart` (`mysqldump --single-transaction`) alongside the local/volume `UPLOAD_DIR` photo folder (`listings/`, `thumbs/`, `pending/`) — see [database/README.md](../database/README.md).
4. **Public Deployment Scope**: Project evaluation runs in the local Java/MySQL setup unless public cloud hosting is explicitly commissioned; do not expose local `127.0.0.1:3306` MySQL directly to the internet.

---

## 5. M7.2.3 Final Practical Audit & Freeze Polish Summary

- **Visual Density & Laptop Fold Alignment (`src/Dashboard.css`, `src/Dashboard.jsx`)**: Compacted desktop hero spotlight cards (`min-height: 208px`, reduced padding/margins, anchored section `scroll-margin-top` offsets) and adjusted the decorative category art icon (`z-index: 0`, `pointer-events: none`, bounded size) so product cards appear immediately above the fold on `1280x720`, `1366x768`, and `1024x768` viewports without icon-over-button overlap.
- **Bootstrap Flex Truncation & Mobile Chat Layout (`src/index.css`, `src/components/chat/Chat.css`)**: Added `.min-w-0 { min-width: 0 !important; }` to fix long-title overflow inside `MeetupReviewModal` (Bootstrap 5.3 does not define `.min-w-0`) and refined mobile chat header subrow truncation (`<= 390px` / `320px`) plus wrapped notice-pill padding so seller names and campus safety banners stay legible without horizontal clipping.
- **WCAG 2.1 AA Accessibility & Theme Transitions (`src/components/chat/FloatingChatButton.jsx`, `tests/m6-chat-backend.mjs`)**: Added explicit token separation and DOM reading order (`flex-direction: row-reverse`) on `FloatingChatButton` so unread count badges satisfy `axe-core` `label-content-name-mismatch` (`0` violations across light/dark routes including unread indicators), and adjusted `m6-chat-backend.mjs` post-theme transition settle delay (`400ms`) so dark-mode contrast checks measure settled surfaces rather than mid-transition frames.
- **Render & Network Hygiene (`src/context/ChatContext.jsx`, `src/Dashboard.jsx`, `src/pages/ListingDetailsPage.jsx`)**: Guarded unchanged `setUnreadSummary` and `setChatStatus` updates to stop no-op polling rerenders across pages, skipped redundant `t = 0s` reaction-window refetches right after `loadInitialHistory`, separated Demo Mode listing effects from Backend `getPublicListings` to avoid double homepage fetches on auth hydration, and deferred `ListingDetailsPage` initial API loading until `authStatus !== 'loading'`.
- **SQL Word-Prefix Search Parity & QA Suite Reconciliation (`backend/.../ListingDao.java`, `backend/.../ListingIntegrationTest.java`, `tests/external-qa-suite.mjs`, `src/Dashboard.jsx`, `index.html`)**: Applied case-insensitive MySQL `REGEXP_LIKE` word-prefix matching `(^|[^a-z0-9])<term>` for alphanumeric search tokens (`#48`), atomic URL browse-state synchronization (`#26` autocomplete category pick clearing `q`), `<meta property="og:image" content="/og-image.jpg" />` (`#50`), and reconciled `tests/external-qa-suite.mjs` (`22/22` assertions on Chrome & Edge) against the ordinary Backend Mode bundle and `IsolatedAuthBrowserServer` (`unimart_test`).
- **Final Freeze Verification (`V007`)**: `npm run lint` (`0` errors, `0` warnings), `npm run build` (ordinary Backend Mode bundle), `backend` Maven JUnit + live MySQL (`57/57`), `tests/m7-unit-race.mjs` (`6/6`), Chrome & Edge `tests/m3-auth-backend.mjs` (`14/14` each), Chrome & Edge `tests/m43-marketplace-backend.mjs` (`18/18` each), Chrome & Edge `tests/m6-chat-backend.mjs` (`25/25` each), Chrome & Edge `tests/m7-hardening-audit.mjs` (`7/7` each), Chrome & Edge `tests/external-qa-suite.mjs` (`22/22` each), Demo Mode `tests/regression.mjs` (`31/31`) & Chrome/Edge `tests/phase8-suite.mjs` (`52/52` each), full 24-step multi-user Chrome journey, full 56-issue external QA PDF audit, and packaged `backend/target/unimart-backend-0.1.0-SNAPSHOT.jar` readiness check (`200`, `schemaVersion: V007`, `emailDeliveryConfigured: true`) all passed cleanly.

---

## 6. Free Public Frontend Showcase Deployment (Vercel Demo Mode)

To host UniMart publicly for zero cost without deploying the Java/MySQL backend online:

- **Framework Preset:** `Vite`
- **Root Directory:** `.` (repository root)
- **Production Branch:** `final-evaluation`
- **Node.js Version:** `22` (`.nvmrc`)
- **Install Command:** `npm ci`
- **Build Command:** `npm run build -- --mode demo`
- **Output Directory:** `dist`
- **Environment Variables:**
  - `VITE_DEMO_MODE=true`
  - `VITE_PUBLIC_SHOWCASE=true`
- **Public Showcase Guards (`src/lib/demoMode.js`, `src/api/authApi.js`, `src/LoginPage.jsx`, `src/components/DemoShowcaseBanner.jsx`):**
  - Displays the browser-local demo notice across marketplace and login views (`"Interactive project demo — data is stored in this browser. Live authentication and cross-device messaging are available in the full-stack version."`).
  - Disables public student registration, password recovery/EmailJS OTP, and Google Identity Services calls so visitor credentials are never collected or persisted.
  - Preserves quick-fill demo accounts (`Student A`, `Student B`, `Admin`), full Demo Mode catalog/admin/chat/single-reaction flows, and `.vercelignore` exclusions (`backend/`, `tests/`, `uploads/`).
  - Ordinary `npm run build` (without `VITE_DEMO_MODE=true` / `VITE_PUBLIC_SHOWCASE=true`) leaves the full-stack Backend Mode unchanged.
