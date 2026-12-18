import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useAuth } from './authContextState.js';
import { useToast } from '../hooks/useToast.js';
import { CartContext } from './cartContextState.js';
import { selectAllListings, selectListingsStatus } from '../store/selectors.js';
import { fetchWishlist, clearWishlist } from '../store/slices/wishlistSlice.js';
import { listingsApi } from '../api/listingsApi.js';
import { notificationsApi } from '../api/notificationsApi.js';
import { isAbortError } from '../api/httpClient.js';
import { canViewListingDetails } from '../lib/listingUtils.js';
import { isUserListingOwner } from '../lib/constants.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { sanitizeInternalPath } from '../lib/pendingAuthIntent.js';
import {
  getAccountKey,
  readPersistedCart,
  writePersistedCart,
  readPersistedNotifications,
  writePersistedNotifications,
  MAX_NOTIFICATIONS
} from '../lib/accountStorage.js';

export function CartProvider({ children }) {
  const { user } = useAuth() || {};
  const dispatch = useDispatch();
  const allListings = useSelector(selectAllListings);
  const listingsStatus = useSelector(selectListingsStatus);
  const { toast: adminAlert, showToast: setAdminAlert, hideToast: hideAdminAlert } = useToast(3500);

  const acctKey = getAccountKey(user);

  const [cartStore, setCartStore] = useState(() => ({
    ownerKey: acctKey,
    entries: acctKey ? readPersistedCart(user) : []
  }));

  const [notifStore, setNotifStore] = useState(() => ({
    ownerKey: acctKey,
    entries: IS_DEMO_MODE && acctKey ? readPersistedNotifications(user) : []
  }));
  const toastedNotifIdsRef = useRef(new Set());

  // Remote cart cache keyed by listingId when an entry isn't in the current paginated catalog slice
  const [remoteCartState, setRemoteCartState] = useState({
    ownerKey: acctKey,
    byId: {}
  });

  const [isMeetupReviewOpen, setIsMeetupReviewOpen] = useState(false);

  // Instant account isolation during render before painting stale user data
  if (cartStore.ownerKey !== acctKey) {
    setCartStore({
      ownerKey: acctKey,
      entries: acctKey ? readPersistedCart(user) : []
    });
    if (isMeetupReviewOpen) {
      setIsMeetupReviewOpen(false);
    }
  }

  if (notifStore.ownerKey !== acctKey) {
    setNotifStore({
      ownerKey: acctKey,
      entries: IS_DEMO_MODE && acctKey ? readPersistedNotifications(user) : []
    });
  }

  if (remoteCartState.ownerKey !== acctKey) {
    setRemoteCartState({
      ownerKey: acctKey,
      byId: {}
    });
  }

  // Hydrate or clear Redux wishlist whenever authenticated user changes
  const syncedWishlistUserRef = useRef(undefined);
  const currentUserId = user?.id || null;
  useEffect(() => {
    if (String(syncedWishlistUserRef.current || '') === String(currentUserId || '')) return;
    syncedWishlistUserRef.current = currentUserId;
    if (currentUserId) {
      dispatch(fetchWishlist(currentUserId));
    } else {
      dispatch(clearWishlist());
    }
  }, [dispatch, currentUserId]);

  const activeOwnerKeyRef = useRef(acctKey);
  useEffect(() => {
    activeOwnerKeyRef.current = acctKey;
  }, [acctKey]);

  const refreshNotifications = useCallback(
    async ({ signal } = {}) => {
      if (!acctKey || !user?.id) return;
      if (IS_DEMO_MODE) {
        setNotifStore({
          ownerKey: acctKey,
          entries: readPersistedNotifications(user)
        });
        return;
      }
      const reqOwnerKey = acctKey;
      try {
        const res = await notificationsApi.listNotifications(user, { page: 1, pageSize: 30, signal });
        if (activeOwnerKeyRef.current !== reqOwnerKey) return;
        setNotifStore((prev) =>
          prev.ownerKey === reqOwnerKey ? { ownerKey: reqOwnerKey, entries: res.items } : prev
        );
      } catch (err) {
        if (!isAbortError(err)) {
          // Keep previous notifications on transient background poll failure
        }
      }
    },
    [acctKey, user]
  );

  // Load notifications on sign-in + react instantly to realtime signal + bounded visible fallback
  useEffect(() => {
    if (!acctKey || !user?.id || IS_DEMO_MODE) return undefined;
    toastedNotifIdsRef.current.clear();
    const controller = new AbortController();
    const initTimer = setTimeout(() => {
      refreshNotifications({ signal: controller.signal });
    }, 0);

    const intervalId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refreshNotifications();
      }
    }, 60000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshNotifications();
      }
    };

    const handleNotifSignal = (event) => {
      const detail = event?.detail || {};
      refreshNotifications();
      const nid = detail.notifId ? String(detail.notifId) : null;
      if (nid && !toastedNotifIdsRef.current.has(nid)) {
        toastedNotifIdsRef.current.add(nid);
        if (toastedNotifIdsRef.current.size > 50) {
          toastedNotifIdsRef.current.clear();
          toastedNotifIdsRef.current.add(nid);
        }
        const title = detail.title ? String(detail.title) : 'New Notification';
        const desc = detail.desc ? `: ${String(detail.desc)}` : '';
        setAdminAlert({
          type: 'info',
          text: `${title}${desc}`
        });
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('unimart:notif-signal', handleNotifSignal);
    }
    return () => {
      clearTimeout(initTimer);
      controller.abort();
      clearInterval(intervalId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('unimart:notif-signal', handleNotifSignal);
      }
    };
  }, [acctKey, user?.id, refreshNotifications, setAdminAlert]);

  // Synchronize persisted cart, Demo notifications, and database resets across tabs
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncAccountStores = () => {
      setCartStore({
        ownerKey: acctKey,
        entries: acctKey ? readPersistedCart(user) : []
      });
      if (IS_DEMO_MODE) {
        setNotifStore({
          ownerKey: acctKey,
          entries: acctKey ? readPersistedNotifications(user) : []
        });
      }
    };
    const handleStorage = (e) => {
      if (!acctKey) return;
      if (e.key === null || e.key.includes(acctKey)) {
        syncAccountStores();
      }
    };
    window.addEventListener('storage', handleStorage);
    window.addEventListener('unimart:database-reset', syncAccountStores);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('unimart:database-reset', syncAccountStores);
    };
  }, [acctKey, user]);

  // Fetch genuine status/price for cart items not present in the current catalog page
  useEffect(() => {
    if (IS_DEMO_MODE || !acctKey || listingsStatus !== 'succeeded' || cartStore.entries.length === 0) {
      return undefined;
    }

    const missingIds = cartStore.entries
      .map((entry) => String(entry.listingId))
      .filter((id) => {
        const inCatalog = allListings.some((l) => String(l.id) === id);
        if (inCatalog) return false;
        return !remoteCartState.byId[id];
      });

    if (missingIds.length === 0) return undefined;

    const controller = new AbortController();
    Promise.all(
      missingIds.map(async (id) => {
        try {
          const res = await listingsApi.getListingById(id, user, { signal: controller.signal });
          return [id, { state: 'loaded', listing: res.data }];
        } catch (err) {
          if (isAbortError(err)) return null;
          if (err?.status === 404 || err?.status === 403) {
            return [id, { state: 'missing', listing: null }];
          }
          return [id, { state: 'error', listing: null }];
        }
      })
    ).then((results) => {
      if (controller.signal.aborted) return;
      const updates = {};
      for (const pair of results) {
        if (pair) updates[pair[0]] = pair[1];
      }
      if (Object.keys(updates).length > 0) {
        setRemoteCartState((prev) =>
          prev.ownerKey === acctKey
            ? { ownerKey: acctKey, byId: { ...prev.byId, ...updates } }
            : prev
        );
      }
    });

    return () => controller.abort();
  }, [acctKey, listingsStatus, cartStore.entries, allListings, remoteCartState.byId, user]);

  const addNotification = useCallback(
    (payload) => {
      if (!IS_DEMO_MODE) return;
      if (!acctKey || !payload?.title) return;
      setNotifStore((prev) => {
        if (prev.ownerKey !== acctKey) return prev;
        if (payload.eventKey && prev.entries.some((n) => n.eventKey === payload.eventKey)) {
          return prev;
        }
        const entry = {
          id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          eventKey: payload.eventKey || null,
          title: String(payload.title),
          desc: String(payload.desc || ''),
          icon: payload.icon || 'notifications',
          read: false,
          createdAt: new Date().toISOString(),
          listingId: payload.listingId != null ? String(payload.listingId) : null,
          linkTo: typeof payload.linkTo === 'string' ? sanitizeInternalPath(payload.linkTo, null) : null
        };
        const nextList = [entry, ...prev.entries].slice(0, MAX_NOTIFICATIONS);
        writePersistedNotifications(user, nextList);
        return { ownerKey: acctKey, entries: nextList };
      });
    },
    [acctKey, user]
  );

  const handleMarkAllNotificationsRead = useCallback(async () => {
    if (!acctKey) return;
    if (IS_DEMO_MODE) {
      setNotifStore((prev) => {
        if (prev.ownerKey !== acctKey || prev.entries.length === 0) return prev;
        const nextList = prev.entries.map((n) => ({ ...n, read: true }));
        writePersistedNotifications(user, nextList);
        return { ownerKey: acctKey, entries: nextList };
      });
      return;
    }

    try {
      await notificationsApi.markAllAsRead(user);
      setNotifStore((prev) =>
        prev.ownerKey === acctKey
          ? { ownerKey: acctKey, entries: prev.entries.map((n) => ({ ...n, read: true })) }
          : prev
      );
    } catch {
      // ignore transient error
    }
  }, [acctKey, user]);

  const handleMarkNotificationRead = useCallback(
    async (id) => {
      if (!acctKey || !id) return;
      if (IS_DEMO_MODE) {
        setNotifStore((prev) => {
          if (prev.ownerKey !== acctKey) return prev;
          const nextList = prev.entries.map((n) =>
            String(n.id) === String(id) ? { ...n, read: true } : n
          );
          writePersistedNotifications(user, nextList);
          return { ownerKey: acctKey, entries: nextList };
        });
        return;
      }

      try {
        await notificationsApi.markAsRead(user, id);
        setNotifStore((prev) =>
          prev.ownerKey === acctKey
            ? {
                ownerKey: acctKey,
                entries: prev.entries.map((n) =>
                  String(n.id) === String(id) ? { ...n, read: true } : n
                )
              }
            : prev
        );
      } catch {
        // ignore transient error
      }
    },
    [acctKey, user]
  );

  const handleClearNotifications = useCallback(() => {
    if (!IS_DEMO_MODE || !acctKey) return;
    setNotifStore({ ownerKey: acctKey, entries: [] });
    writePersistedNotifications(user, []);
  }, [acctKey, user]);

  // Reconcile persisted cart entries against resolved live listings
  useEffect(() => {
    if (!acctKey || listingsStatus !== 'succeeded' || cartStore.ownerKey !== acctKey) {
      return;
    }
    if (cartStore.entries.length === 0) return;

    let changed = false;
    const prunedTitles = [];
    const priceChangedMsgs = [];
    const updatedEntries = [];

    for (const entry of cartStore.entries) {
      const idStr = String(entry.listingId);
      const catalogMatch = allListings.find((l) => String(l.id) === idStr);
      const remoteMatch = remoteCartState.byId[idStr];

      if (!catalogMatch && !IS_DEMO_MODE) {
        // Still waiting for remote lookup OR transient error -> keep entry safely
        if (!remoteMatch || remoteMatch.state === 'error') {
          updatedEntries.push(entry);
          continue;
        }
      }

      const live = catalogMatch || remoteMatch?.listing || null;
      const isConfirmedMissing = IS_DEMO_MODE ? !live : (Boolean(remoteMatch?.state === 'missing') && !live);

      if (
        isConfirmedMissing ||
        (live &&
          (!canViewListingDetails(live, user).allowed ||
            live.status === 'pending' ||
            live.status === 'rejected' ||
            isUserListingOwner(live, user)))
      ) {
        changed = true;
        prunedTitles.push(live?.title || entry.addedTitle || 'an unavailable listing');
        continue;
      }

      const livePrice = Number(live?.price) || 0;
      if (live && entry.addedPrice !== null && livePrice !== entry.addedPrice) {
        changed = true;
        priceChangedMsgs.push(`Updated price for "${live.title}" to ₹${livePrice.toLocaleString('en-IN')}.`);
        updatedEntries.push({ ...entry, addedPrice: livePrice, addedTitle: live.title });
      } else {
        updatedEntries.push(entry);
      }
    }

    if (changed) {
      const timer = setTimeout(() => {
        writePersistedCart(user, updatedEntries);
        setCartStore((prev) =>
          prev.ownerKey === acctKey ? { ownerKey: acctKey, entries: updatedEntries } : prev
        );
        if (prunedTitles.length > 0) {
          setAdminAlert({
            type: 'info',
            text: `Removed unavailable item${prunedTitles.length > 1 ? 's' : ''} (${prunedTitles.join(', ')}) from your cart.`
          });
        } else if (priceChangedMsgs.length > 0) {
          setAdminAlert({
            type: 'info',
            text: priceChangedMsgs[0]
          });
        }
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [acctKey, listingsStatus, allListings, remoteCartState.byId, cartStore, user, setAdminAlert]);

  const cartItems = useMemo(() => {
    if (!acctKey) return [];
    return cartStore.entries.map((entry) => {
      const idStr = String(entry.listingId);
      const catalogMatch = allListings.find((l) => String(l.id) === idStr);
      const remoteMatch = remoteCartState.byId[idStr];
      const live = catalogMatch || remoteMatch?.listing || null;

      if (!live) {
        const confirmedUnavailable = remoteMatch?.state === 'missing' || (IS_DEMO_MODE && listingsStatus === 'succeeded');
        return {
          id: entry.listingId,
          listingId: idStr,
          title: confirmedUnavailable ? (entry.addedTitle || 'Unavailable listing') : (entry.addedTitle || 'Loading listing...'),
          price: entry.addedPrice ?? 0,
          seller: 'Campus Member',
          meetupSpot: '',
          image: null,
          icon: 'shopping_bag',
          status: confirmedUnavailable ? 'unavailable' : 'loading',
          isAvailable: false
        };
      }

      const isSold = live.status === 'sold';
      const isValidPublic = live.status === 'approved' || live.status === 'reserved';
      const isAvailable = isValidPublic && !isSold && !isUserListingOwner(live, user);

      return {
        id: live.id,
        listingId: String(live.id),
        seller_id: live.seller_id,
        seller: live.seller || 'Campus Seller',
        title: live.title,
        category: live.category,
        price: Number(live.price) || 0,
        origPrice: live.origPrice,
        meetupSpot: live.notes || live.meetupSpot || live.meetup_spot || 'Library Entrance',
        image: live.image || (Array.isArray(live.photos) && live.photos[0]) || null,
        icon: live.icon || 'shopping_bag',
        condition: live.condition,
        status: live.status || 'approved',
        isAvailable,
        unavailableReason: isSold ? 'Sold' : !isValidPublic ? 'Unavailable' : null,
        listingObj: live
      };
    });
  }, [acctKey, cartStore.entries, allListings, remoteCartState.byId, listingsStatus, user]);

  const eligibleCartItems = useMemo(
    () => cartItems.filter((item) => item.isAvailable),
    [cartItems]
  );

  const cartSubtotal = useMemo(
    () => eligibleCartItems.reduce((sum, item) => sum + (Number(item.price) || 0), 0),
    [eligibleCartItems]
  );

  const handleAddToCart = useCallback(
    (product) => {
      if (!acctKey) {
        setAdminAlert({
          type: 'danger',
          text: 'Please sign in with your college account to add items to your cart.'
        });
        return { added: false, requiresAuth: true };
      }
      if (!product || product.id === undefined || product.id === null) {
        return { added: false };
      }
      if (isUserListingOwner(product, user)) {
        setAdminAlert({
          type: 'info',
          text: 'You cannot add your own listing to your campus cart.'
        });
        return { added: false, ownListing: true };
      }
      if (product.status === 'sold') {
        setAdminAlert({
          type: 'warning',
          text: 'This listing has already been sold.'
        });
        return { added: false };
      }
      if (
        (product.status && product.status !== 'approved' && product.status !== 'reserved') ||
        !canViewListingDetails(product, user).allowed
      ) {
        setAdminAlert({
          type: 'warning',
          text: 'Only approved available listings can be added to the cart.'
        });
        return { added: false };
      }

      const latestEntries = readPersistedCart(user);
      const strId = String(product.id);
      if (latestEntries.some((e) => String(e.listingId) === strId)) {
        setCartStore({ ownerKey: acctKey, entries: latestEntries });
        setAdminAlert({
          type: 'info',
          text: `"${product.title}" is already in your campus cart.`
        });
        return { added: false, duplicate: true };
      }

      const nextEntries = [
        ...latestEntries,
        {
          listingId: strId,
          addedPrice: Number(product.price) || 0,
          addedTitle: product.title ? String(product.title).trim() : null,
          addedAt: new Date().toISOString()
        }
      ];
      writePersistedCart(user, nextEntries);
      setCartStore({ ownerKey: acctKey, entries: nextEntries });
      setAdminAlert({
        type: 'success',
        text: `Added "${product.title}" to your campus cart!`
      });
      return { added: true };
    },
    [acctKey, user, setAdminAlert]
  );

  const handleRemoveFromCart = useCallback(
    (id) => {
      if (!acctKey) return;
      const strId = String(id);
      const latestEntries = readPersistedCart(user);
      const nextEntries = latestEntries.filter((entry) => String(entry.listingId) !== strId);
      writePersistedCart(user, nextEntries);
      setCartStore({ ownerKey: acctKey, entries: nextEntries });
      setAdminAlert({
        type: 'info',
        text: 'Item removed from cart.'
      });
    },
    [acctKey, user, setAdminAlert]
  );

  const openMeetupReview = useCallback(() => {
    if (!acctKey) {
      setAdminAlert({
        type: 'danger',
        text: 'Please sign in to review campus meetup plans.'
      });
      return;
    }
    if (eligibleCartItems.length === 0) {
      setAdminAlert({
        type: 'warning',
        text: 'Add at least one available listing to review meetup details.'
      });
      return;
    }
    setIsMeetupReviewOpen(true);
  }, [acctKey, eligibleCartItems.length, setAdminAlert]);

  const closeMeetupReview = useCallback(() => {
    setIsMeetupReviewOpen(false);
  }, []);

  const cartContextValue = useMemo(
    () => ({
      cartItems,
      eligibleCartItems,
      cartSubtotal,
      isCartSyncing: listingsStatus === 'loading' || listingsStatus === 'idle',
      notifications: notifStore.entries,
      adminAlert,
      setAdminAlert,
      hideAdminAlert,
      handleAddToCart,
      handleRemoveFromCart,
      isMeetupReviewOpen,
      openMeetupReview,
      closeMeetupReview,
      addNotification,
      refreshNotifications,
      handleMarkAllNotificationsRead,
      handleMarkNotificationRead,
      handleClearNotifications: IS_DEMO_MODE ? handleClearNotifications : undefined
    }),
    [
      cartItems,
      eligibleCartItems,
      cartSubtotal,
      listingsStatus,
      notifStore.entries,
      adminAlert,
      setAdminAlert,
      hideAdminAlert,
      handleAddToCart,
      handleRemoveFromCart,
      isMeetupReviewOpen,
      openMeetupReview,
      closeMeetupReview,
      addNotification,
      refreshNotifications,
      handleMarkAllNotificationsRead,
      handleMarkNotificationRead,
      handleClearNotifications
    ]
  );

  return (
    <CartContext.Provider value={cartContextValue}>
      {children}
    </CartContext.Provider>
  );
}
