import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { listingsApi } from '../../api/listingsApi.js';

function extractSliceError(err, fallback) {
  if (!err) return fallback;
  const message = err.message || fallback;
  if (typeof err.status === 'number' || err.code || err.partialUpdate) {
    return {
      message,
      status: err.status ?? 0,
      code: err.code || 'API_ERROR',
      retryAfterSeconds: err.retryAfterSeconds ?? null,
      ...(err.partialUpdate ? { partialUpdate: err.partialUpdate } : {})
    };
  }
  return message;
}

export function getActionErrorMessage(payload, fallback = 'Action failed') {
  if (!payload) return fallback;
  if (typeof payload === 'string') return payload;
  return payload.message || fallback;
}

export function isConflictPayload(payload) {
  return Boolean(payload && typeof payload === 'object' && (payload.status === 409 || payload.code?.includes('STALE') || payload.code?.includes('CONFLICT')));
}

export const fetchListings = createAsyncThunk(
  'listings/fetchListings',
  async (params = {}, { rejectWithValue, signal }) => {
    try {
      const response = await listingsApi.getListings(params, { signal });
      return response.data || [];
    } catch (err) {
      return rejectWithValue(extractSliceError(err, 'Failed to fetch listings'));
    }
  }
);

export const createListing = createAsyncThunk(
  'listings/createListing',
  async ({ data, currentUser }, { rejectWithValue }) => {
    try {
      const response = await listingsApi.createListing(data, currentUser);
      return response.data;
    } catch (err) {
      return rejectWithValue(extractSliceError(err, 'Failed to create listing'));
    }
  }
);

export const updateListing = createAsyncThunk(
  'listings/updateListing',
  async ({ id, updates, currentUser }, { rejectWithValue }) => {
    try {
      const response = await listingsApi.updateListing(id, updates, currentUser);
      return { data: response.data, editType: response.editType, message: response.message };
    } catch (err) {
      return rejectWithValue(extractSliceError(err, 'Failed to update listing'));
    }
  }
);

export const approveListing = createAsyncThunk(
  'listings/approveListing',
  async (
    { id, currentUser, expectedUpdatedAt, expectedPendingEditCreatedAt, expectedListingVersion, expectedProposalVersion, hasPendingEdit },
    { rejectWithValue }
  ) => {
    try {
      const response = await listingsApi.approveListing(id, currentUser, {
        expectedUpdatedAt,
        expectedPendingEditCreatedAt,
        expectedListingVersion,
        expectedProposalVersion,
        hasPendingEdit
      });
      return response.data;
    } catch (err) {
      return rejectWithValue(extractSliceError(err, 'Failed to approve listing'));
    }
  }
);

export const rejectListing = createAsyncThunk(
  'listings/rejectListing',
  async (
    { id, currentUser, expectedUpdatedAt, expectedPendingEditCreatedAt, expectedListingVersion, expectedProposalVersion, hasPendingEdit, reason },
    { rejectWithValue }
  ) => {
    try {
      const response = await listingsApi.rejectListing(id, currentUser, {
        expectedUpdatedAt,
        expectedPendingEditCreatedAt,
        expectedListingVersion,
        expectedProposalVersion,
        hasPendingEdit,
        reason
      });
      return { id, data: response.data, message: response.message };
    } catch (err) {
      return rejectWithValue(extractSliceError(err, 'Failed to reject listing'));
    }
  }
);

export const deleteListing = createAsyncThunk(
  'listings/deleteListing',
  async ({ id, currentUser, version }, { rejectWithValue }) => {
    try {
      await listingsApi.deleteListing(id, currentUser, { version });
      return id;
    } catch (err) {
      return rejectWithValue(extractSliceError(err, 'Failed to delete listing'));
    }
  }
);

const initialState = {
  items: [],
  status: 'idle', // 'idle' | 'loading' | 'succeeded' | 'failed'
  error: null,
  activeFetchRequestId: null
};

export const listingsSlice = createSlice({
  name: 'listings',
  initialState,
  reducers: {
    setListingsSnapshot: (state, action) => {
      state.status = 'succeeded';
      state.items = Array.isArray(action.payload) ? action.payload : [];
      state.error = null;
    },
    upsertListing: (state, action) => {
      const item = action.payload;
      if (!item || item.id == null) return;
      const idx = state.items.findIndex((i) => String(i.id) === String(item.id));
      if (idx !== -1) {
        state.items[idx] = item;
      } else {
        state.items.unshift(item);
      }
      if (state.status === 'idle') {
        state.status = 'succeeded';
      }
    }
  },
  extraReducers: (builder) => {
    builder
      // fetchListings
      .addCase(fetchListings.pending, (state, action) => {
        state.activeFetchRequestId = action.meta.requestId;
        state.status = 'loading';
        state.error = null;
      })
      .addCase(fetchListings.fulfilled, (state, action) => {
        if (state.activeFetchRequestId && state.activeFetchRequestId !== action.meta.requestId) {
          return;
        }
        state.status = 'succeeded';
        state.items = action.payload;
        state.error = null;
      })
      .addCase(fetchListings.rejected, (state, action) => {
        if (state.activeFetchRequestId && state.activeFetchRequestId !== action.meta.requestId) {
          return;
        }
        state.status = 'failed';
        state.error = getActionErrorMessage(action.payload, action.error.message || 'Failed to load listings');
      })

      // createListing
      .addCase(createListing.fulfilled, (state, action) => {
        if (action.payload) {
          state.items.unshift(action.payload);
        }
      })

      // updateListing
      .addCase(updateListing.fulfilled, (state, action) => {
        const item = action.payload?.data || action.payload;
        if (item && item.id) {
          const index = state.items.findIndex((i) => String(i.id) === String(item.id));
          if (index !== -1) {
            state.items[index] = item;
          }
        }
      })
      .addCase(updateListing.rejected, (state, action) => {
        const partialItem = action.payload?.partialUpdate?.updatedListing;
        if (partialItem && partialItem.id) {
          const index = state.items.findIndex((i) => String(i.id) === String(partialItem.id));
          if (index !== -1) {
            state.items[index] = partialItem;
          }
        }
      })

      // approveListing
      .addCase(approveListing.fulfilled, (state, action) => {
        if (action.payload) {
          const index = state.items.findIndex((item) => String(item.id) === String(action.payload.id));
          if (index !== -1) {
            state.items[index] = action.payload;
          }
        }
      })

      // rejectListing
      .addCase(rejectListing.fulfilled, (state, action) => {
        const { id, data } = action.payload;
        if (data) {
          const index = state.items.findIndex((item) => String(item.id) === String(data.id));
          if (index !== -1) {
            state.items[index] = data;
          }
        } else {
          state.items = state.items.filter((item) => String(item.id) !== String(id));
        }
      })

      // deleteListing
      .addCase(deleteListing.fulfilled, (state, action) => {
        state.items = state.items.filter((item) => String(item.id) !== String(action.payload));
      });
  },
});

export const { setListingsSnapshot, upsertListing } = listingsSlice.actions;

export default listingsSlice.reducer;
