import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { wishlistApi } from '../../api/wishlistApi.js';

export const fetchWishlist = createAsyncThunk(
  'wishlist/fetchWishlist',
  async (userId, { rejectWithValue }) => {
    if (!userId) return { listingIds: [], entries: [], userId: null };
    try {
      const response = await wishlistApi.getWishlist(userId);
      const uniqueIds = [...new Set((response.listingIds || []).map((id) => String(id)))];
      const entries = Array.isArray(response.items) ? response.items : [];
      return { listingIds: uniqueIds, entries, userId };
    } catch (err) {
      return rejectWithValue(err.message || 'Failed to load saved listings');
    }
  }
);

export const toggleWishlistItem = createAsyncThunk(
  'wishlist/toggleWishlistItem',
  async ({ userId, listingId }, { getState, rejectWithValue }) => {
    if (!userId) {
      return rejectWithValue('Please sign in with your college account to save items.');
    }
    try {
      const strId = String(listingId);
      const currentItems = getState().wishlist?.items || [];
      const currentlySaved = currentItems.some((id) => String(id) === strId);
      const res = await wishlistApi.toggleWishlist(userId, strId, currentlySaved);
      const saved = Boolean(res?.saved);
      return { listingId: strId, saved, listing: res.listing || null, message: res.message };
    } catch (err) {
      return rejectWithValue(err.message || 'Failed to update saved items');
    }
  }
);

export const removeWishlistItem = createAsyncThunk(
  'wishlist/removeWishlistItem',
  async ({ userId, listingId }, { rejectWithValue }) => {
    if (!userId) {
      return rejectWithValue('Authentication required.');
    }
    try {
      await wishlistApi.removeFromWishlist(userId, listingId);
      return String(listingId);
    } catch (err) {
      return rejectWithValue(err.message || 'Failed to remove saved item');
    }
  }
);

const initialState = {
  items: [], // Unique saved listing IDs scoped to loadedUserId
  entries: [], // Hydrated listing objects or unavailable stubs from /api/wishlist
  status: 'idle', // 'idle' | 'loading' | 'succeeded' | 'failed'
  error: null,
  loadedUserId: null,
  pendingToggleIds: []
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
      state.pendingToggleIds = [];
    }
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchWishlist.pending, (state, action) => {
        const nextUserId = action.meta.arg || null;
        if (String(state.loadedUserId || '') !== String(nextUserId || '')) {
          state.items = [];
          state.entries = [];
          state.loadedUserId = nextUserId;
        }
        state.status = 'loading';
        state.error = null;
      })
      .addCase(fetchWishlist.fulfilled, (state, action) => {
        state.status = 'succeeded';
        state.items = action.payload.listingIds;
        state.entries = action.payload.entries;
        state.loadedUserId = action.payload.userId;
        state.error = null;
      })
      .addCase(fetchWishlist.rejected, (state, action) => {
        state.status = 'failed';
        state.error = action.payload || 'Failed to load wishlist';
      })
      .addCase(toggleWishlistItem.pending, (state, action) => {
        const strId = String(action.meta.arg?.listingId);
        if (!state.pendingToggleIds.includes(strId)) {
          state.pendingToggleIds.push(strId);
        }
      })
      .addCase(toggleWishlistItem.fulfilled, (state, action) => {
        const { listingId, saved, listing } = action.payload;
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== listingId);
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
        const strId = String(action.meta.arg?.listingId);
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== strId);
      })
      .addCase(removeWishlistItem.fulfilled, (state, action) => {
        const removedId = action.payload;
        state.items = state.items.filter((id) => String(id) !== removedId);
        state.entries = state.entries.filter((entry) => String(entry?.id) !== removedId);
      });
  }
});

export const { addToWishlist, removeFromWishlist, clearWishlist } = wishlistSlice.actions;

export default wishlistSlice.reducer;
