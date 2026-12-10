# UNIMART — Live Evaluation Demo Playbook (5–8 Minutes)

Follow this step-by-step script for a smooth, deterministic viva/project evaluation walkthrough.

---

## Two Evaluation Modes: Backend Mode (M3–M7) vs Demo Mode

### Option A: Live Full-Stack Backend Mode (Authentication + Marketplace + Admin Moderation + Messaging)
1. Ensure MySQL 8.0 has `V001` through `V006` applied and `backend/.env` configured (`DB_*`, `AUTH_CHALLENGE_SECRET`).
2. Provision a genuine verified Campus Admin and development student accounts via `AdminProvisionCli` (see [backend/README.md](../backend/README.md) — never stored in SQL/source).
3. Launch backend + Vite dev proxy via `.\start-unimart.bat`.
4. Show genuine `@chitkara.edu.in` login/registration, persistent Sell submissions & photo uploads (`PS5` short titles + JPEG compression), Admin `/admin` queue review (mandatory rejection/removal reasons, edit diff review, `409` concurrency safety), buyer search/wishlist/cart reconciliation, persistent MySQL seller notifications, and native persistent buyer-seller chat (`/api/conversations*`, read receipts, reactions, and campus meetup drafts).

### Option B: Offline Demo Showcase (5–8 Minutes UI Walkthrough)
1. Run the application cleanly in demo mode:
   ```bash
   npx vite build --mode demo
   npm run preview
   ```
   *(Use `--mode demo` to enable `?as=` account switching, demo quick-fill buttons, simulated OTP preview, and `Reset demo data`. Ordinary `npm run build` disables all demo shortcuts cleanly.)*
2. **Reset Demo Data First**:
   - In demo mode (`--mode demo`), open `/?as=admin` -> open **Review center** (`/admin`) -> click **Reset demo data** -> **Reset Everything**, OR run `localStorage.clear()` and refresh `/` so all 8 seeded campus items and clean demo accounts are loaded.
3. Keep the Demo Credentials handy (or use the quick-fill buttons on `/login` in demo mode):
   - **Student A (Seller)**: `satkar0696.becse25@chitkara.edu.in` / `student123`
   - **Student B (Buyer)**: `priya.k@chitkara.edu.in` / `student123`
   - **Campus Admin**: `admin@chitkara.edu.in` / `Unimart@123`

---

## Step-by-Step Demo Flow

### Minute 0:00 – 1:00 | Guest Discovery & URL Search Continuity
1. Open `/` as **Guest**. Show the curated spotlight banner, category filter pills, and the 8 seeded items.
2. Search `"CALC"` -> show instant autocomplete suggestions & recent searches -> press **Enter**.
3. Open Filters -> show price validation (`minPrice > maxPrice` warning) -> set valid range / sort (`Price: Low to High`), pointing out URL query synchronization (`?q=...&sort=price-asc`).
4. Click Dark Mode toggle in Navbar to showcase semantic cream/maroon vs dark surface theme continuity.

### Minute 1:00 – 2:30 | Auth Intent Preservation & Two-Step Selling (Student A)
1. Click **Save** (Heart) or **+ Sell** while logged out -> show seamless redirect to `/login` preserving intent.
2. On `/login`, click the **Satkar Singh (Student)** demo quick-fill card and submit (notice no raw passwords saved in session storage, and guest intent opens/resumes automatically).
3. In **List an Item (`Step 1: Details`)**, enter Title (`Clean Code Paperback`), Category (`Books & Notes`), Price (`550`), MRP (`1200`), Condition (`Like New`), Meetup Spot (`Library Entrance`), Description, then click **Next: Photos**.
4. Pick 1–2 quick sample campus photos (or upload a local JPG/PNG to demonstrate client-side compression) -> submit.
5. Point out `My Listings` tab showing the item in **Pending review** status (visible only to Student A and Admin — invisible to Guests/other students). Sign out via Navbar profile chip.

### Minute 2:30 – 4:15 | Admin Review Center Moderation (`/admin`)
1. Sign in with **Campus Admin** demo filler (`admin@chitkara.edu.in`) — or navigate directly with `/?as=admin` — and open `/admin`.
2. Show the warm maroon & cream **Review center**: sidebar queue counters, 6-card metrics summary strip, and category filtering.
3. Click the newly submitted pending row to open **AdminListingInspector** -> switch photos / inspect seller identity -> click **Approve**.
4. Confirm the metrics strip updates live (`Approved` increments, `Needs review` drops to `0`). Sign out.

### Minute 4:15 – 5:45 | Buyer Discovery, Gallery, Meetup Plan & Chat (Student B)
1. Sign in as **Student B** (`Priya K.`).
2. Search `"Clean Code"` -> confirm Student A's approved listing now appears publicly.
3. Open `/listing/<id>` -> show multi-photo thumbnail switching, click main image for fullscreen lightbox (`Esc` to close), click **Save**, and click **Add to Cart**.
4. Open `/saved` -> show persisted Saved listing -> click **View in Cart / Review Campus Meetup Plan** (`MeetupReviewModal`) -> click **Open Chat & Draft Message to Satkar Singh** -> send a sample meetup inquiry inside `ChatModal` (in Backend Mode, threads persist in MySQL across accounts and browser sessions; in Demo Mode, threads stay isolated in `localStorage`).

### Minute 5:45 – 7:15 | Staged Live-Edit Diff, Sold Lifecycle & Reconciliation
1. *(Optional if time permits)* Switch to **Student A**, click **Edit Listing**, lower price from `₹550` to `₹490`, and save -> demonstrate that price-only changes apply live immediately (**Auto-Accepted • Live in Marketplace**) while notifying/updating Student B's Cart & `/saved` price.
2. *(Optional non-price edit diff)* Next, update the **title or description** -> show `"Edit pending review"` badge while the live catalog keeps the previously approved copy safely intact. Switch to **Admin** -> show **View changes** inline diff table -> **Approve** -> confirm updated content is live.
3. Switch to **Student A**, open listing -> click **Mark as Sold** -> point out item leaves public search while owner sees `"Mark as Available"` relist control and buyer receives automatic `/saved` + Cart unavailability reconciliation notice.

---

## Live Recovery Commands (If Needed During Demo)

- **Reset catalog & chat state instantly**: Log in as Admin (`/?as=admin`) -> **Reset demo data** -> **Reset Everything**.
- **Clean local browser state completely**: Open DevTools Console -> `localStorage.clear(); sessionStorage.clear(); location.href = '/';`
