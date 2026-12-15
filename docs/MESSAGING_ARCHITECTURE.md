# UniMart — M5–M6 Native Persistent Buyer-Seller Messaging Architecture

This document specifies UniMart's native persistent buyer-seller messaging backend (**M5**) and React adaptive REST polling integration (**M6–M7**), built on **Java 21 (`HttpServer`)**, **JDBC**, **MySQL 8.0 (`V007`)**, and server-managed **HttpOnly session + CSRF** architecture.

In ordinary Backend Mode, `ChatContext.jsx`, `ChatModal.jsx`, `FloatingChatButton.jsx`, `MeetupReviewModal.jsx`, and `chatMapper.js` connect directly to `/api/conversations*`, while Demo Mode (`--mode demo`) retains isolated local threads cleanly.

---

## 1. Existing Frontend Chat Contract Audit (`ChatContext`, `ChatModal`, `MeetupReviewModal`)

Auditing `src/context/ChatContext.jsx`, `src/components/chat/ChatModal.jsx`, `src/components/chat/FloatingChatButton.jsx`, `src/components/Navbar.jsx`, `src/components/ListingCard.jsx`, `src/pages/ListingDetailsPage.jsx`, `src/pages/SavedPage.jsx`, `src/components/MeetupReviewModal.jsx`, and `src/lib/pendingAuthIntent.js`:

| Requirement | Persistent Server Data (MySQL `V007`) | Browser-Only Presentation State (M6) |
|---|---|---|
| Conversation ID | `conversations.id` (`BIGINT`) | `activeConversationId` |
| Listing & Seller/Buyer IDs | `listing_id`, `buyer_id`, `seller_id` (`FK -> listings, users`) | Derived strictly from server response |
| Other Participant Display | `users.name`, `users.department`, `account_status` | `avatar`, `badge`, `roleLabel` (`Buyer` / `Seller`) |
| Listing Companion Metadata | Live `listings` (`title`, `price`, `origPrice`, `condition`, `meetupSpot`, `status`, primary photo URL) | `showListingDetails`, `isFullScreen`, `mobileView` |
| Conversation Ordering | `last_activity_at DESC, id DESC` | Sidebar search filter (`searchQuery`) |
| Message Identity & Sender | `messages.id`, `conversation_seq`, `sender_id`, `client_message_id` | `"You"` label computed from `isMine` (`senderId === user.id`) |
| Message Body & Timestamp | Plain-text `body` (`1..1000` chars), server `TIMESTAMP(3) created_at` | Localized date dividers & time strings (`en-IN`) |
| Read Receipt & Unread Count | `buyer_last_read_seq`, `seller_last_read_seq`, `buyer_unread_count`, `seller_unread_count` | Pending/Failed local send states; `"Sent"` / `"Read"` UI labels |
| Message Reactions | `message_reactions (message_id, user_id, emoji)` for `❤️ 👍 😊 👏 🔥` | Picker popover toggle (`selectedReactionMessageId`) |
| Meetup & Composer Drafts | **Not stored in DB** (user must explicitly submit) | `draftsByConvId[conversationId]` (browser-local, conversation-scoped) |

### Current Chat Entry Points
1. `ListingCard.jsx` (`onChatClick` in `Dashboard.jsx` & `SavedPage.jsx`)
2. `ListingDetailsPage.jsx` (`handleChatClick`, plus `open_chat` replay in `pendingAuthIntent.js`)
3. `MeetupReviewModal.jsx` -> `Navbar.jsx` (`onOpenSellerChat` -> `openChatWithItem(targetItem, { draftText })`)
4. `Navbar.jsx` (mobile bottom nav `Chats` tab + notification popover unread chat strip)
5. `FloatingChatButton.jsx` (floating `Messages` pill + minimized bar)

---

## 2. Database Schema (`V006__messaging.sql`)

Preserves `V001` through `V005` untouched and adds three `InnoDB` / `utf8mb4` tables:

- **`conversations`**:
  - `id BIGINT AUTO_INCREMENT PRIMARY KEY`
  - `listing_id BIGINT NOT NULL` (`FK -> listings(id) ON DELETE CASCADE`)
  - `buyer_id BIGINT NOT NULL`, `seller_id BIGINT NOT NULL` (`FK -> users(id) ON DELETE RESTRICT`, `CHECK (buyer_id <> seller_id)`)
  - `UNIQUE KEY uq_conversations_listing_buyer_seller (listing_id, buyer_id, seller_id)` — prevents duplicate buyer-seller threads per listing even under concurrent requests.
  - Indexed activity sorting: `KEY idx_conversations_buyer_activity (buyer_id, last_activity_at, id)` and `KEY idx_conversations_seller_activity (seller_id, last_activity_at, id)`.
  - Per-conversation sequence and read-state counters: `next_message_seq`, `last_message_id`, `last_message_seq`, `last_message_sender_id`, `last_message_preview`, `last_message_at`, `last_activity_at`, `buyer_last_read_seq`, `buyer_last_read_at`, `buyer_unread_count`, `seller_last_read_seq`, `seller_last_read_at`, `seller_unread_count`.
- **`messages`**:
  - `id BIGINT AUTO_INCREMENT PRIMARY KEY`
  - `conversation_id BIGINT NOT NULL` (`FK -> conversations(id) ON DELETE CASCADE`)
  - `sender_id BIGINT NOT NULL` (`FK -> users(id) ON DELETE RESTRICT`)
  - `conversation_seq BIGINT NOT NULL` (`UNIQUE KEY uq_messages_conv_seq (conversation_id, conversation_seq)`)
  - `client_message_id VARCHAR(64) NOT NULL` (`UNIQUE KEY uq_messages_idempotency (conversation_id, sender_id, client_message_id)`)
  - `body VARCHAR(1000) NOT NULL` (`CHECK (CHAR_LENGTH(TRIM(body)) >= 1 AND CHAR_LENGTH(body) <= 1000)`)
  - `created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)`
- **`message_reactions` (`V006` + `V007`)**:
  - `PRIMARY KEY (message_id, user_id)` (tightened in `V007__single_reaction_per_user.sql` after retaining each user's most recent reaction per message via `ROW_NUMBER() OVER (PARTITION BY message_id, user_id ORDER BY created_at DESC, emoji DESC)`), enforcing at most one reaction per user per message atomically.
  - `emoji VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL` (`CHECK (emoji IN ('❤️', '👍', '😊', '👏', '🔥'))`) — uses `utf8mb4_bin` so supplementary-plane emojis remain strictly distinct.

---

## 3. Core Engineering Guarantees (Viva Reference)

### Authoritative Identities & Non-Disclosure
- **Buyer ID** on `POST /api/conversations` is derived strictly from the authenticated `AuthSession`.
- **Seller ID** is derived strictly from `listings.seller_id`. Client-supplied `buyerId`, `sellerId`, `senderId`, `recipientId`, or `conversationId` body fields are rejected with `400`.
- Every conversation/message endpoint checks `buyer_id == actor.id() || seller_id == actor.id()`. Non-participants **and** administrators receive `404 CONVERSATION_NOT_FOUND` (no admin private-chat inspection endpoint).
- Unauthenticated or suspended-account requests fail with `401`/`403` (`AuthService.resolveActiveSession` revokes sessions for suspended users immediately).
- Participant `email` and `student_id` are never serialized in messaging responses.

### Concurrent Message Ordering & Polling Cursor Safety
- A global `AUTO_INCREMENT messages.id` does **not** guarantee commit order under concurrent transactions (Transaction B could acquire `id=101` and commit before Transaction A with `id=100`, causing an `afterId=101` poll to permanently miss `id=100`).
- **Solution (`ConversationDao` + `MessageDao`)**:
  1. All multi-table write transactions follow one strict lock hierarchy: `listings FOR UPDATE` -> `conversations FOR UPDATE` (preventing deadlocks with `ListingDao` and `ModerationDao`).
  2. Inside `MessageDao.sendMessage`, holding `conversations FOR UPDATE` serializes concurrent sends on the same conversation and assigns a strictly monotonic per-conversation `conversation_seq = next_message_seq + 1`.
  3. Because `conversation_seq` matches exact transaction commit order, polling `GET /api/conversations/{id}/messages?afterSeq=<lastSeenSeq>` can never skip an in-flight concurrent send.

### Idempotent Message Submission
- Every `POST /api/conversations/{id}/messages` requires `clientMessageId` (`1..64` chars, `[A-Za-z0-9._:-]`).
- If `(conversation_id, sender_id, client_message_id)` already exists:
  - Same normalized `body`: returns `200 OK` with `{ message, idempotentReplay: true }` without inserting a duplicate or incrementing unread counts.
  - Different `body`: returns `409 IDEMPOTENCY_CONFLICT`.

### Read Receipts & Unread Counts
- Per-participant monotonic read cursors (`buyer_last_read_seq`, `seller_last_read_seq`) advance via `Math.max(currentReadSeq, requestedSeq)` and never regress.
- Users can only update their own read cursor (never marking their own outgoing message read on behalf of the recipient).
- Receipt terminology is strictly honest: `"Sent"` (persisted on server, `conversationSeq > otherParticipantLastReadSeq`) and `"Read"` (`conversationSeq <= otherParticipantLastReadSeq`). No `"Delivered"` status is claimed.
- `GET /api/conversations/unread-count` returns both `totalUnreadMessages` (`unreadTotal`) and `unreadConversationsCount` derived directly from MySQL state.

### Listing Lifecycle Behavior
| Listing State | New Conversation (`POST /api/conversations`) | Existing Conversation History | Sending New Messages | Listing Companion Metadata |
|---|---|---|---|---|
| **Approved** | Allowed (`201`) | Full access | Allowed | Live title, price, meetup spot, primary photo URL (`availability: "available"`) |
| **Sold** | Rejected (`409 LISTING_SOLD`) | Full access | Allowed (meetup coordination) | Live title/price, `status: "sold"`, `image: null` for buyer (no public photo bypass) |
| **Relisted** | Allowed (`201`) | Full access | Allowed | Restored to `availability: "available"` + live photo URL |
| **Pending / Rejected** | Rejected (`404 LISTING_NOT_FOUND`) | Non-owner sees unavailable stub if previously created | Blocked (`409 LISTING_UNAVAILABLE`) | Redacted unavailable stub for buyer |
| **Removed / Soft-Deleted** | Rejected (`404 LISTING_NOT_FOUND`) | Preserved read-only | Blocked (`409 LISTING_REMOVED`) | Redacted safe stub (`"Removed Listing"` / `"Deleted Listing"`, `removed: true`, `price: null`, `image: null`) |
| **Pending Proposed Edit** | Allowed if live listing is `approved` | Full access | Allowed | Live `listings` columns only; proposed `listing_pending_edits` never leaked |
| **Suspended Participant** | Rejected (`401`/`403` caller, `409` seller) | Active participant retains history | Blocked (`409 PARTICIPANT_UNAVAILABLE`) | `participant.accountStatus: "suspended"` |

---

## 4. REST API Contract (`MessagingHandlers`)

All endpoints require verified active session cookies (`401`/`403` otherwise) and emit `Cache-Control: no-store`, `Pragma: no-cache`. All `POST` endpoints require `Origin`/`Referer` allowlist, `X-Requested-With: UniMart`, and `Content-Type: application/json` (`CsrfGuard.verifyJsonMutation`).

| Method & Path | Rate Limit | Request | Response & Status Codes |
|---|---|---|---|
| `GET /api/conversations/unread-count` | Unthrottled | — | `200 { totalUnreadMessages, unreadTotal, unreadConversationsCount }` |
| `GET /api/conversations?page=1&pageSize=20` | Unthrottled | `page >= 1`, `pageSize <= 50` | `200 { items: [Conversation], pagination }` (no N+1 queries) |
| `POST /api/conversations` | `30 / 60s` per user | `{ "listingId": 42 }` | `201 { conversation, created: true }` or `200 { conversation, created: false }` |
| `GET /api/conversations/{id}` | Unthrottled | — | `200 { conversation }` or `404` |
| `GET /api/conversations/{id}/messages` | Unthrottled | `limit` (default `40`, max `100`), optional `beforeSeq` OR `afterSeq` | `200 { conversationId, items, hasMore, nextCursor, latestSeq, myLastReadSeq, otherParticipantLastReadSeq }` |
| `POST /api/conversations/{id}/messages` | `30 / 60s` per user | `{ "body": "...", "clientMessageId": "..." }` | `201 { message, conversation, idempotentReplay: false }` (`200` on replay, `409` on conflict, `400` on invalid/oversized) |
| `POST /api/conversations/{id}/read` | `120 / 60s` per user | `{}` or `{ "lastReadSeq": 12 }` | `200 { conversation, myLastReadSeq, unreadCount, totalUnreadMessages, unreadConversationsCount }` |
| `POST /api/conversations/{id}/messages/{messageId}/reactions` | `60 / 60s` per user | `{ "emoji": "👍", "action": "toggle" }` | `200 { message }` |

### Sample JSON Responses (Synthetic Fixture Data)

`POST /api/conversations` (`201 Created`):
```json
{
  "created": true,
  "conversation": {
    "id": 14,
    "listingId": 42,
    "buyerId": 101,
    "sellerId": 202,
    "participant": {
      "id": 202,
      "name": "Student Seller",
      "displayName": "Student Seller",
      "department": "CSE",
      "roleLabel": "Seller",
      "avatar": "S",
      "badge": "S",
      "accountStatus": "active"
    },
    "listing": {
      "id": 42,
      "title": "Engineering Graphics Kit",
      "price": 450.00,
      "origPrice": 900.00,
      "condition": "Like New",
      "category_id": "lab-engineering-gear",
      "category": "Lab & Engineering Gear",
      "meetupSpot": "Library Entrance",
      "image": "/api/listings/42/photos/88",
      "thumb": "/api/listings/42/photos/88?variant=thumb",
      "status": "approved",
      "availability": "available",
      "unavailable": false,
      "removed": false,
      "canViewDetails": true,
      "canSendMessages": true
    },
    "unreadCount": 0,
    "lastMessageSeq": 0,
    "myLastReadSeq": 0,
    "otherParticipantLastReadSeq": 0,
    "lastMessage": null,
    "canSendMessages": true,
    "sendDisabledReason": null
  }
}
```

`GET /api/conversations/14/messages?limit=40` (`200 OK`):
```json
{
  "conversationId": 14,
  "items": [
    {
      "id": 501,
      "conversationId": 14,
      "senderId": 101,
      "senderName": "Student Buyer",
      "isMine": true,
      "conversationSeq": 1,
      "clientMessageId": "msg-550e8400-e29b-41d4-a716-446655440000",
      "type": "text",
      "body": "Hi! Is this still available near Library Entrance?",
      "createdAt": "2026-12-09T14:15:30.125Z",
      "readReceipt": "Read",
      "isReadByRecipient": true,
      "reactions": ["👍"],
      "myReactions": [],
      "reactionCounts": { "👍": 1 }
    }
  ],
  "hasMore": false,
  "nextCursor": null,
  "latestSeq": 1,
  "myLastReadSeq": 0,
  "otherParticipantLastReadSeq": 1
}
```

---

## 5. M6 Frontend Integration & Adaptive REST Polling

1. **API, Helpers & Mapping Layer (`src/api/chatApi.js`, `src/api/chatMapper.js`, `src/context/chatHelpers.js`)**:
   - `chatApi.js` exposes same-origin REST wrappers (`getConversations`, `startOrGetConversation`, `getConversation`, `getMessages`, `sendMessage`, `markAsRead`, `getUnreadCount`, `toggleReaction`) preserving BIGINT-safe trimmed string IDs (`String(listingId).trim()`).
   - `chatMapper.js` translates server `Conversation` and `Message` DTOs into the existing `ChatModal` contract, determines sender ownership strictly by comparing server IDs (`String(senderId) === String(viewerId)`), and formats timestamps/dates deterministically from server `createdAt`.
   - `chatHelpers.js` centralizes pure polling constants, draft storage helpers, Demo-mode storage helpers, error formatting, and `reconcileSendOutcomeInThread` so outgoing send/retry confirmations never falsely complete `loadedInitial` before initial history retrieval finishes.
2. **Account Isolation & State Management (`src/context/ChatContext.jsx`)**:
   - Preserves Demo Mode (`IS_DEMO_MODE`, local `unimart_chat_conversations_v6_<accountKey>`) while driving ordinary builds strictly via Backend Mode APIs without `localStorage` message fallbacks.
   - Enforces `accountEpochRef` + active account key validation across every async fetch/poll/send/reaction call so delayed responses from a prior account or logged-out session cannot overwrite active UI state.
   - Isolates editable per-conversation drafts (`unimart_chat_drafts_v1_<accountKey>`) locally by account and conversation ID without persisting private message histories.
3. **Adaptive Sequential Polling, Read-Cursor & Ownership Safety**:
   - Schedules sequential `setTimeout` polls via `runPollCycle` + `AbortController` guarded by a monotonic `pollCycleIdRef` ownership token (`ownsCycle()`), preventing aborted pre-logout/pre-switch poll cycles from resetting newer active polling state or scheduling duplicate timers: `~2000ms` for the active visible thread, `~5000ms` for an open inbox list, and `~12000ms` for background/minimized authenticated state.
   - Stops immediately on logout or `401`, pauses when `document.hidden` is true, refreshes immediately on `visibilitychange`, `focus`, and `online`, and applies exponential backoff (plus `Retry-After`) up to `30s` on errors.
   - Performs bounded contiguous `afterSeq` catch-up loops (up to `5` pages of `100`), prepends older history via `beforeSeq` (`limit=40`) while preserving scroll offset in `ChatModal.jsx`, refreshes the newest `<= 100` loaded window every alternate tick, and rotates 1 bounded older `100`-message chunk when `> 100` messages are loaded so reactions and `Read` receipts stay synchronized without downloading entire server histories.
   - Merges refreshed page-1 inbox summaries into loaded deeper pages by ID without truncating conversations >20 across live activity reordering.
4. **Idempotency, Reactions, Read Receipts & Concurrency Refinement**:
   - Generates a stable `clientMessageId` (`cm_<uuid>`) per submission, displays honest `Pending` (`Sending...`) and `Failed` states, reuses the exact `clientMessageId` on `Retry` (reconciling `200 idempotentReplay` and surfacing `409 IDEMPOTENCY_CONFLICT`), and never invents a `Delivered` state.
   - Uses explicit `"set"` (add/replace via atomic `INSERT ... ON DUPLICATE KEY UPDATE`) and `"remove"` (scoped `DELETE ... AND emoji = ?`) actions serialized per message in `ChatContext.jsx`, with poll-start epoch guards preventing stale background polls from overwriting newly confirmed reactions, `.reaction-pick-btn.active` highlighting in `ChatModal.jsx` / `Chat.css`, and 1-click removal on `button.reaction-emoji-mine` badges.
   - Submits `POST /api/conversations/{id}/read` with explicit `lastReadSeq` computed strictly from incoming messages actually incorporated in `mappedMsgs` and visible to the user (never acknowledging un-fetched `serverLatestSeq` messages and never running on background inbox polls or hidden tabs).
   - `ConversationDao.findByIdForUpdate` uses `FOR UPDATE OF c` (MySQL 8.0) so `markAsRead` locks only the `conversations` row and eliminates lock-order inversion against `MessageDao.sendMessage` (`listings -> conversations`).
5. **Entry Points & Safe Rendering**:
   - All entry points (`Dashboard.jsx`, `ListingDetailsPage.jsx`, `SavedPage.jsx`, `Navbar.jsx`, `FloatingChatButton.jsx`, `MeetupReviewModal.jsx`, guest `open_chat` intent replay) connect to genuine persistent conversations; `MeetupReviewModal` rechecks live listing availability and prices before prefilling editable drafts without auto-sending or clearing the cart.
   - `ChatModal.jsx` renders message text strictly as plain React text nodes (zero `dangerouslySetInnerHTML`) and dynamically transitions removed-listing conversations to read-only history.

---

## 6. Cloud Mode Messaging & Hybrid Realtime Architecture (Phase C4)

When built with `VITE_APP_MODE=cloud`, UniMart preserves every invariant above inside **Cloud Firestore Standard (Spark, ₹0)** and **Vercel Hobby Serverless (`api/index.js`)**, implemented cleanly in `server/cloud/messagingValidators.js`, `server/cloud/handlers/messagingHandlers.js`, `firebase/firestore.rules`, `src/lib/firebaseClient.js`, and `src/context/ChatContext.jsx`.

### Firestore Collections (`C4-v1`)
1. **`conversations/{convId}`**: Deterministic SHA-256 identity `conv_<hash(listingId|buyerUid|sellerUid)>` guarantees 100% atomic conversation deduplication under concurrent `POST /api/conversations` requests without extra lock documents. Stores participant IDs, listing ID, monotonic `lastMessageSeq`, `buyerLastReadSeq`, `sellerLastReadSeq`, unread counts, and last-message preview.
2. **`conversations/{convId}/messages/{seqKey}`**: Zero-padded 10-digit document ID (`0000000001`, ...) matching `conversationSeq`. Stores sender ID, `clientMessageId`, plain-text `body` (`1..1000` chars), `createdAtMs`, `updatedAtMs`, and V007 user-keyed map `reactionsByUser[uid] = { emoji, updatedAt, updatedAtMs }`.
3. **`conversations/{convId}/idempotency/{keyHash}`**: Keyed by `sha256(senderUid|clientMessageId)` with `bodyHash`, `messageId`, and `conversationSeq`.
4. **`users/{uid}/conversations/{convId}`**: Account-scoped inbox projection updated atomically inside creation, send, and mark-read transactions for O(pageSize) `orderBy('lastActivityMs', 'desc')` inbox queries and fast `where('unreadCount', '>', 0)` unread totals.
5. **`users/{uid}/chatSignals/inbox`**: Lightweight realtime signal doc containing ONLY opaque monotonic counters (`revision`, `lastEventAtMs`, `lastAuthEventAtMs`) and `recentChanges[convId]` (`{ lastMessageSeq, lastReactionAtMs, lastReadAtMs, updatedAtMs }`, bounded to 20 threads). **Zero** message bodies, emails, student IDs, or listing titles.

### Atomic Transactions, Sequence Safety, Idempotency & Reactions
- **Single-Transaction Message Send (`sendCloudMessage`)**: Reads `conversations/{convId}`, `idempotency/{keyHash}`, `listings/{listingId}`, other participant `users/{otherUid}`, and both `chatSignals/inbox` docs *before* any write. If `idempotency` matches `bodyHash`, returns `200 idempotentReplay: true` with zero writes; mismatches return `409 IDEMPOTENCY_CONFLICT`. Otherwise increments `nextSeq = lastMessageSeq + 1` and writes message, idempotency record, conversation metadata, both inbox projections, and both `chatSignals/inbox` docs atomically — making permanent sequence gaps impossible.
- **Monotonic Read Receipts (`POST /api/conversations/{id}/read`)**: Clamps `lastReadSeq` to `lastMessageSeq`, enforces `Math.max(currentReadSeq, target)`, and if incoming messages exist beyond a partial read cursor, reads the unread tail inside the transaction so overlapping reads + concurrent sends never yield negative or stale unread counts.
- **V007 Single Reaction Per User**: `reactionsByUser[uid]` structurally limits each user to at most 1 emoji per message; `action: "remove"` only deletes if `reactionsByUser[uid].emoji === emoji` (protecting newer replacements from stale removals), and bumps `updatedAtMs` so `GET .../messages?updatedAfterMs=...` catches historical reaction bursts in a single indexed query.

### Hybrid Realtime Synchronization & Session-Linked Listener Security
Instead of 2-second REST polling on Vercel Hobby or opening private `conversations`/`messages` collections to direct client reads:
1. After the existing `HttpOnly` Firebase session cookie is validated, the client calls `POST /api/auth/realtime-token` (`verifyCsrf` + `requireVerified`) to obtain a short-lived (`<= 55m`) **Firebase Custom Token** embedding `{ rtSessionHash, rtIssuedAtMs, rtExpiresAtMs, emailVerified: true, emailDomain: 'chitkara.edu.in' }`, signed in strictly with `inMemoryPersistence` (zero `localStorage`/`IndexedDB` credentials).
2. **`firebase/firestore.rules`** remains strict **deny-by-default** across all collections, permitting `allow get` (never `list` or write) ONLY on `/users/{uid}/chatSignals/inbox` when the token's `rtExpiresAtMs` is valid, `!exists(/databases/.../revokedSessions/$(rtSessionHash))`, `users/{uid}.profileComplete == true`, `emailVerified == true`, `accountStatus == 'active'`, and `rtIssuedAtMs > sessionsRevokedAtMs`.
3. `POST /api/auth/logout` (both single-browser and `allDevices: true`) and account suspension touch `chatSignals/inbox.lastAuthEventAtMs`, causing Firestore to re-evaluate rules and immediately terminate revoked browsers with `permission-denied` while other logged-in browsers survive on ordinary single-browser logout.
4. Client watermarks suppress REST refetches on own-mutation echoes; remote updates wake up incremental `afterSeq` / `updatedAfterMs` REST fetches in ~150ms. If realtime is unavailable while signed in and visible, conservative backoff fallback runs at `15s` (active) / `30s` (inbox) / `60s` (minimized, up to `120s`) and stops completely on hidden tabs or logout.

### Firestore Indexes, Spark/Hobby Free-Tier Assumptions & C5 Prerequisites
- **Indexes**: Core messaging queries (`messages.conversationSeq`, `messages.updatedAtMs`, `users/{uid}/conversations.lastActivityMs`, `users/{uid}/conversations.unreadCount`) rely on Firestore automatic single-field indexes; catalog queries use the composite indexes in `firebase/firestore.indexes.json`.
- **Free-Tier Spark/Hobby Budget (10 / 25 / 50 Daily Active Students)**: At ~30 messages + 10 reactions + 10 read acks per student/day, daily usage stays around ~2.8k–16k Firestore reads and ~2.7k–13.5k writes vs. Spark's `50,000` reads/day & `20,000` writes/day limit (~18k–25k Vercel function invocations/month vs Hobby `100,000`–`1M`/month limit depending on current plan quota), comfortably within ₹0 non-commercial campus demo limits.
- **Emulator Verification vs C5 Live Prerequisites**: Phase C4 is fully verified locally against Firebase Auth (`:9099`) & Firestore (`:8085`) emulators + `local-test-adapter`. Live C5 deployment still requires owner provisioning of the Firebase Spark project (Auth, Firestore, `firestore.rules` + `firestore.indexes.json`, service account) and live Private Vercel Blob (`BLOB_READ_WRITE_TOKEN`).
