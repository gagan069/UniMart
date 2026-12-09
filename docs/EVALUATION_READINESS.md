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
