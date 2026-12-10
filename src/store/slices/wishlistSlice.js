import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { wishlistApi } from '../../api/wishlistApi.js';

export const fetchWishlist = createAsyncThunk(
  'wishlist/fetchWishlist',
  async (userId, { getState, rejectWithValue }) => {
    if (!userId) return { listingIds: [], entries: [], userId: null, startEpoch: getState().wishlist?.accountEpoch ?? 0 };
    const normalizedUserId = String(userId);
    const startEpoch = getState().wishlist?.accountEpoch ?? 0;
    try {
      const response = await wishlistApi.getWishlist(normalizedUserId);
      const uniqueIds = [...new Set((response.listingIds || []).map((id) => String(id)))];
      const entries = Array.isArray(response.items) ? response.items : [];
      return { listingIds: uniqueIds, entries, userId: normalizedUserId, startEpoch };
    } catch (err) {
      return rejectWithValue({
        message: err.message || 'Failed to load saved listings',
        userId: normalizedUserId,
        startEpoch
      });
    }
  }
);

export const toggleWishlistItem = createAsyncThunk(
  'wishlist/toggleWishlistItem',
  async ({ userId, listingId }, { getState, rejectWithValue }) => {
    if (!userId) {
      return rejectWithValue('Please sign in with your college account to save items.');
    }
    const normalizedUserId = String(userId);
    const startEpoch = getState().wishlist?.accountEpoch ?? 0;
    try {
      const strId = String(listingId);
      const currentItems = getState().wishlist?.items || [];
      const currentlySaved = currentItems.some((id) => String(id) === strId);
      const res = await wishlistApi.toggleWishlist(normalizedUserId, strId, currentlySaved);
      const afterState = getState().wishlist;
      const stale =
        !afterState ||
        afterState.accountEpoch !== startEpoch ||
        String(afterState.loadedUserId || '') !== normalizedUserId;
      const saved = Boolean(res?.saved);
      return { listingId: strId, userId: normalizedUserId, startEpoch, stale, saved, listing: res.listing || null, message: res.message };
    } catch (err) {
      return rejectWithValue({
        message: err.message || 'Failed to update saved items',
        userId: normalizedUserId,
        startEpoch
      });
    }
  }
);

export const removeWishlistItem = createAsyncThunk(
  'wishlist/removeWishlistItem',
  async ({ userId, listingId }, { getState, rejectWithValue }) => {
    if (!userId) {
      return rejectWithValue('Authentication required.');
    }
    const normalizedUserId = String(userId);
    const startEpoch = getState().wishlist?.accountEpoch ?? 0;
    try {
      await wishlistApi.removeFromWishlist(normalizedUserId, listingId);
      const afterState = getState().wishlist;
      const stale =
        !afterState ||
        afterState.accountEpoch !== startEpoch ||
        String(afterState.loadedUserId || '') !== normalizedUserId;
      return { listingId: String(listingId), userId: normalizedUserId, startEpoch, stale };
    } catch (err) {
      return rejectWithValue({
        message: err.message || 'Failed to remove saved item',
        userId: normalizedUserId,
        startEpoch
      });
    }
  }
);

const initialState = {
  items: [], // Unique saved listing IDs scoped to loadedUserId
  entries: [], // Hydrated listing objects or unavailable stubs from /api/wishlist
  status: 'idle', // 'idle' | 'loading' | 'succeeded' | 'failed'
  error: null,
  loadedUserId: null,
  activeFetchRequestId: null,
  accountEpoch: 0,
  mutationVersion: 0,
  activeFetchStartVersion: 0,
  recentOpsById: {},
  pendingToggleIds: [],
  pendingOpByListingId: {}
};

export const wishlistSlice = createSlice({
  name: 'wishlist',
  initialState,
  reducers: {
    addToWishlist: (state, action) => {
      const id = String(action.payload?.id ?? action.payload);
      if (id && !state.items.some((item) => String(typeof item === 'object' ? item.id : item) === id)) {
        state.items.push(id);
      }
    },
    removeFromWishlist: (state, action) => {
      const id = String(action.payload?.id ?? action.payload);
      state.items = state.items.filter((item) => String(typeof item === 'object' ? item.id : item) !== id);
      state.entries = state.entries.filter((entry) => String(entry?.id) !== id);
    },
    clearWishlist: (state) => {
      state.items = [];
      state.entries = [];
      state.status = 'idle';
      state.error = null;
      state.loadedUserId = null;
      state.activeFetchRequestId = null;
      state.accountEpoch += 1;
      state.mutationVersion = 0;
      state.activeFetchStartVersion = 0;
      state.recentOpsById = {};
      state.pendingToggleIds = [];
      state.pendingOpByListingId = {};
    }
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchWishlist.pending, (state, action) => {
        const nextUserId = action.meta.arg ? String(action.meta.arg) : null;
        if (String(state.loadedUserId || '') !== String(nextUserId || '')) {
          state.items = [];
          state.entries = [];
          state.pendingToggleIds = [];
          state.pendingOpByListingId = {};
          state.recentOpsById = {};
          state.mutationVersion = 0;
          state.accountEpoch += 1;
          state.loadedUserId = nextUserId;
        }
        state.activeFetchRequestId = action.meta.requestId;
        state.activeFetchStartVersion = state.mutationVersion;
        state.status = 'loading';
        state.error = null;
      })
      .addCase(fetchWishlist.fulfilled, (state, action) => {
        const payloadUserId = action.payload.userId ? String(action.payload.userId) : null;
        if (
          !state.activeFetchRequestId ||
          state.activeFetchRequestId !== action.meta.requestId ||
          String(state.loadedUserId || '') !== String(payloadUserId || '')
        ) {
          return;
        }
        state.status = 'succeeded';
        let reconciledIds = [...action.payload.listingIds];
        let reconciledEntries = [...action.payload.entries];

        // Preserve any same-account mutations that completed after this fetch began
        for (const [opListingId, op] of Object.entries(state.recentOpsById || {})) {
          if (!op || op.version <= state.activeFetchStartVersion) continue;
          if (op.saved) {
            if (!reconciledIds.includes(opListingId)) {
              reconciledIds.unshift(opListingId);
            }
            if (op.listing) {
              reconciledEntries = [
                op.listing,
                ...reconciledEntries.filter((entry) => String(entry?.id) !== opListingId)
              ];
            }
          } else {
            reconciledIds = reconciledIds.filter((id) => id !== opListingId);
            reconciledEntries = reconciledEntries.filter((entry) => String(entry?.id) !== opListingId);
          }
        }

        state.items = reconciledIds;
        state.entries = reconciledEntries;
        state.loadedUserId = payloadUserId;
        state.error = null;
      })
      .addCase(fetchWishlist.rejected, (state, action) => {
        if (!state.activeFetchRequestId || state.activeFetchRequestId !== action.meta.requestId) {
          return;
        }
        state.status = 'failed';
        state.error =
          (action.payload && typeof action.payload === 'object' ? action.payload.message : action.payload) ||
          'Failed to load wishlist';
      })
      .addCase(toggleWishlistItem.pending, (state, action) => {
        const argUserId = action.meta.arg?.userId ? String(action.meta.arg.userId) : '';
        if (!argUserId || String(state.loadedUserId || '') !== argUserId) {
          return;
        }
        const strId = String(action.meta.arg?.listingId);
        state.pendingOpByListingId[strId] = action.meta.requestId;
        if (!state.pendingToggleIds.includes(strId)) {
          state.pendingToggleIds.push(strId);
        }
      })
      .addCase(toggleWishlistItem.fulfilled, (state, action) => {
        const { listingId, userId, startEpoch, stale, saved, listing } = action.payload;
        if (
          stale ||
          state.accountEpoch !== startEpoch ||
          String(state.loadedUserId || '') !== String(userId || '')
        ) {
          return;
        }
        const activeOpId = state.pendingOpByListingId[listingId];
        if (!activeOpId || activeOpId !== action.meta.requestId) {
          return;
        }
        delete state.pendingOpByListingId[listingId];
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== listingId);
        state.mutationVersion += 1;
        state.recentOpsById[listingId] = {
          version: state.mutationVersion,
          saved: Boolean(saved),
          listing: listing || null
        };
        if (saved) {
          if (!state.items.some((id) => String(id) === listingId)) {
            state.items.unshift(listingId);
          }
          if (listing) {
            state.entries = [listing, ...state.entries.filter((entry) => String(entry?.id) !== listingId)];
          }
        } else {
          state.items = state.items.filter((id) => String(id) !== listingId);
          state.entries = state.entries.filter((entry) => String(entry?.id) !== listingId);
        }
      })
      .addCase(toggleWishlistItem.rejected, (state, action) => {
        const argUserId = action.meta.arg?.userId ? String(action.meta.arg.userId) : '';
        if (String(state.loadedUserId || '') !== argUserId) {
          return;
        }
        const strId = String(action.meta.arg?.listingId);
        const activeOpId = state.pendingOpByListingId[strId];
        if (!activeOpId || activeOpId !== action.meta.requestId) {
          return;
        }
        delete state.pendingOpByListingId[strId];
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== strId);
      })
      .addCase(removeWishlistItem.pending, (state, action) => {
        const argUserId = action.meta.arg?.userId ? String(action.meta.arg.userId) : '';
        if (!argUserId || String(state.loadedUserId || '') !== argUserId) {
          return;
        }
        const strId = String(action.meta.arg?.listingId);
        state.pendingOpByListingId[strId] = action.meta.requestId;
        if (!state.pendingToggleIds.includes(strId)) {
          state.pendingToggleIds.push(strId);
        }
      })
      .addCase(removeWishlistItem.fulfilled, (state, action) => {
        const { listingId, userId, startEpoch, stale } = action.payload;
        if (
          stale ||
          state.accountEpoch !== startEpoch ||
          String(state.loadedUserId || '') !== String(userId || '')
        ) {
          return;
        }
        const activeOpId = state.pendingOpByListingId[listingId];
        if (!activeOpId || activeOpId !== action.meta.requestId) {
          return;
        }
        delete state.pendingOpByListingId[listingId];
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== listingId);
        state.mutationVersion += 1;
        state.recentOpsById[listingId] = {
          version: state.mutationVersion,
          saved: false,
          listing: null
        };
        state.items = state.items.filter((id) => String(id) !== listingId);
        state.entries = state.entries.filter((entry) => String(entry?.id) !== listingId);
      })
      .addCase(removeWishlistItem.rejected, (state, action) => {
        const argUserId = action.meta.arg?.userId ? String(action.meta.arg.userId) : '';
        if (String(state.loadedUserId || '') !== argUserId) {
          return;
        }
        const strId = String(action.meta.arg?.listingId);
        const activeOpId = state.pendingOpByListingId[strId];
        if (!activeOpId || activeOpId !== action.meta.requestId) {
          return;
        }
        delete state.pendingOpByListingId[strId];
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== strId);
      });
  }
});

export const { addToWishlist, removeFromWishlist, clearWishlist } = wishlistSlice.actions;

export default wishlistSlice.reducer;
