import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { wishlistApi } from '../../api/wishlistApi.js';

export const fetchWishlist = createAsyncThunk(
  'wishlist/fetchWishlist',
  async (userId, { rejectWithValue }) => {
    if (!userId) return { listingIds: [], userId: null };
    try {
      const response = await wishlistApi.getWishlist(userId);
      const uniqueIds = [...new Set((response.listingIds || []).map((id) => String(id)))];
      return { listingIds: uniqueIds, userId };
    } catch (err) {
      return rejectWithValue(err.message || 'Failed to load saved listings');
    }
  }
);

export const toggleWishlistItem = createAsyncThunk(
  'wishlist/toggleWishlistItem',
  async ({ userId, listingId }, { rejectWithValue }) => {
    if (!userId) {
      return rejectWithValue('Please sign in with your college account to save items.');
    }
    try {
      const strId = String(listingId);
      const res = await wishlistApi.toggleWishlist(userId, listingId);
      const saved = Boolean(res?.message && res.message.toLowerCase().includes('added'));
      return { listingId: strId, saved, message: res.message };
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
  items: [], // Stores unique saved listing IDs scoped to loadedUserId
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
    },
    clearWishlist: (state) => {
      state.items = [];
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
        if (state.loadedUserId !== nextUserId) {
          // Immediately clear stale items when switching users so previous account items never flash
          state.items = [];
          state.loadedUserId = nextUserId;
        }
        state.status = 'loading';
        state.error = null;
      })
      .addCase(fetchWishlist.fulfilled, (state, action) => {
        state.status = 'succeeded';
        state.items = action.payload.listingIds;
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
        const { listingId, saved } = action.payload;
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== listingId);
        if (saved) {
          if (!state.items.some((id) => String(id) === listingId)) {
            state.items.push(listingId);
          }
        } else {
          state.items = state.items.filter((id) => String(id) !== listingId);
        }
      })
      .addCase(toggleWishlistItem.rejected, (state, action) => {
        const strId = String(action.meta.arg?.listingId);
        state.pendingToggleIds = state.pendingToggleIds.filter((id) => id !== strId);
      })
      .addCase(removeWishlistItem.fulfilled, (state, action) => {
        const removedId = action.payload;
        state.items = state.items.filter((id) => String(id) !== removedId);
      });
  }
});

export const { addToWishlist, removeFromWishlist, clearWishlist } = wishlistSlice.actions;

export default wishlistSlice.reducer;
