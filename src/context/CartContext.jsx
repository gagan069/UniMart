import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useAuth } from './authContextState.js';
import { useToast } from '../hooks/useToast.js';
import { CartContext } from './cartContextState.js';
import { selectAllListings, selectListingsStatus } from '../store/selectors.js';
import { fetchWishlist, clearWishlist } from '../store/slices/wishlistSlice.js';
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
    entries: acctKey ? readPersistedNotifications(user) : []
  }));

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
      entries: acctKey ? readPersistedNotifications(user) : []
    });
  }

  // Hydrate or clear Redux wishlist whenever authenticated user changes
  const syncedWishlistUserRef = useRef(undefined);
  const currentUserId = user?.id || null;
  useEffect(() => {
    if (syncedWishlistUserRef.current === currentUserId) return;
    syncedWishlistUserRef.current = currentUserId;
    if (currentUserId) {
      dispatch(fetchWishlist(currentUserId));
    } else {
      dispatch(clearWishlist());
    }
  }, [dispatch, currentUserId]);

  // Synchronize persisted cart, notifications, and database resets across tabs
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncAccountStores = () => {
      setCartStore({
        ownerKey: acctKey,
        entries: acctKey ? readPersistedCart(user) : []
      });
      setNotifStore({
        ownerKey: acctKey,
        entries: acctKey ? readPersistedNotifications(user) : []
      });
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

  const addNotification = useCallback(
    (payload) => {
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

  const handleMarkAllNotificationsRead = useCallback(() => {
    if (!acctKey) return;
    setNotifStore((prev) => {
      if (prev.ownerKey !== acctKey || prev.entries.length === 0) return prev;
      const nextList = prev.entries.map((n) => ({ ...n, read: true }));
      writePersistedNotifications(user, nextList);
      return { ownerKey: acctKey, entries: nextList };
    });
  }, [acctKey, user]);

  const handleMarkNotificationRead = useCallback(
    (id) => {
      if (!acctKey) return;
      setNotifStore((prev) => {
        if (prev.ownerKey !== acctKey) return prev;
        const nextList = prev.entries.map((n) =>
          String(n.id) === String(id) ? { ...n, read: true } : n
        );
        writePersistedNotifications(user, nextList);
        return { ownerKey: acctKey, entries: nextList };
      });
    },
    [acctKey, user]
  );

  const handleClearNotifications = useCallback(() => {
    if (!acctKey) return;
    setNotifStore({ ownerKey: acctKey, entries: [] });
    writePersistedNotifications(user, []);
  }, [acctKey, user]);

  // Reconcile persisted cart entries once live listings finish loading (never wipe during load)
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
      const live = allListings.find((l) => String(l.id) === String(entry.listingId));
      // Remove if missing/deleted, inaccessible, pending/rejected, or owned by current user
      if (
        !live ||
        !canViewListingDetails(live, user).allowed ||
        live.status === 'pending' ||
        live.status === 'rejected' ||
        isUserListingOwner(live, user)
      ) {
        changed = true;
        if (live?.title) {
          prunedTitles.push(live.title);
        } else if (entry.addedTitle) {
          prunedTitles.push(entry.addedTitle);
        } else {
          prunedTitles.push('an unavailable listing');
        }
        continue;
      }

      const livePrice = Number(live.price) || 0;
      if (entry.addedPrice !== null && livePrice !== entry.addedPrice) {
        changed = true;
        priceChangedMsgs.push(`Updated price for "${live.title}" to ₹${livePrice.toLocaleString('en-IN')}.`);
        updatedEntries.push({ ...entry, addedPrice: livePrice });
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
  }, [acctKey, listingsStatus, allListings, cartStore, user, setAdminAlert]);

  // Build resolved live cart items from persisted listing IDs & live Redux listings
  const cartItems = useMemo(() => {
    if (!acctKey) return [];
    return cartStore.entries.map((entry) => {
      const live = allListings.find((l) => String(l.id) === String(entry.listingId));
      if (!live) {
        return {
          id: entry.listingId,
          listingId: entry.listingId,
          title: listingsStatus === 'succeeded' ? 'Unavailable listing' : 'Loading listing...',
          price: entry.addedPrice ?? 0,
          seller: 'Campus Member',
          meetupSpot: '',
          image: null,
          icon: 'shopping_bag',
          status: listingsStatus === 'succeeded' ? 'unavailable' : 'loading',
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
  }, [acctKey, cartStore.entries, allListings, listingsStatus, user]);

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
      if (!IS_DEMO_MODE && user) {
        setAdminAlert({
          type: 'info',
          text: 'Campus Cart persistence requires M4 backend integration. Switch to Demo Mode (--mode demo) to test interactive cart flows.'
        });
        return { added: false, backendBoundary: true };
      }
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
      handleMarkAllNotificationsRead,
      handleMarkNotificationRead,
      handleClearNotifications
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
