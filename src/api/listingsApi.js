import { IS_DEMO_MODE, IS_CLOUD_MODE } from '../lib/demoMode.js';
import { apiRequest } from './httpClient.js';
import { normalizeBackendListing } from './listingMapper.js';
import { listingsApi as demoListingsApi } from './listingsDemoApi.js';

function normalizePhotoIdForMode(rawId) {
  if (rawId === undefined || rawId === null) return null;
  const str = String(rawId).trim();
  if (!str) return null;
  if (IS_CLOUD_MODE) return str;
  return /^\d+$/.test(str) ? Number(str) : str;
}

function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 0) {
    throw new Error('Malformed image data URL.');
  }
  const header = dataUrl.slice(5, commaIdx).toLowerCase();
  const mime = header.split(';', 2)[0].trim() || 'image/jpeg';
  const base64 = dataUrl.slice(commaIdx + 1);
  const binaryStr = atob(base64);
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i += 1) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

async function uploadSingleCloudPhoto(photo, { signal } = {}) {
  let blob;
  if (typeof photo === 'string' && photo.startsWith('data:')) {
    blob = dataUrlToBlob(photo);
  } else if (typeof photo === 'string') {
    const response = await fetch(photo, { credentials: 'same-origin', signal });
    if (!response.ok) {
      throw new Error('Unable to load selected photo data.');
    }
    blob = await response.blob();
  } else if (photo && (photo.data || photo.dataUrl)) {
    const raw = photo.data || photo.dataUrl;
    blob = typeof raw === 'string' && raw.startsWith('data:') ? dataUrlToBlob(raw) : raw;
  } else {
    throw new Error('Unsupported photo upload input.');
  }

  const contentType = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
  const res = await apiRequest('/api/media/upload', {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: blob,
    signal
  });
  if (!res?.uploadId) {
    throw new Error('Photo upload did not return an upload identifier.');
  }
  return { uploadId: String(res.uploadId) };
}

async function assetOrUrlToDataUrl(url) {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) {
    throw new Error('Unable to load selected photo data.');
  }
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to encode photo data.'));
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(blob);
  });
}

async function toFullPhotoUploads(photos = [], existingListing = null) {
  if (IS_CLOUD_MODE) {
    const metaList = Array.isArray(existingListing?.photoMeta) ? existingListing.photoMeta : [];
    const results = [];
    for (const photo of photos) {
      if (!photo) continue;
      if (typeof photo === 'object' && photo.uploadId) {
        results.push({ uploadId: String(photo.uploadId) });
      } else if (typeof photo === 'object' && photo.existingPhotoId != null) {
        results.push({ existingPhotoId: String(photo.existingPhotoId) });
      } else if (typeof photo === 'string' && !photo.startsWith('data:')) {
        const matched = metaList.find(
          (m) => m && (m.url === photo || m.thumbUrl === photo || m.thumbnailUrl === photo)
        );
        if (matched?.id != null) {
          results.push({ existingPhotoId: String(matched.id) });
        } else {
          results.push(await uploadSingleCloudPhoto(photo));
        }
      } else {
        results.push(await uploadSingleCloudPhoto(photo));
      }
    }
    return results;
  }

  const results = [];
  for (const photo of photos) {
    if (!photo) continue;
    if (typeof photo === 'string' && photo.startsWith('data:')) {
      results.push({ data: photo });
    } else if (typeof photo === 'string') {
      const dataUrl = await assetOrUrlToDataUrl(photo);
      results.push({ data: dataUrl });
    } else if (photo.data || photo.dataUrl) {
      results.push({ data: photo.data || photo.dataUrl });
    }
  }
  return results;
}

async function toPendingEditPhotoSlots(photos = [], existingListing = null) {
  const liveMeta = Array.isArray(existingListing?.photoMeta) ? existingListing.photoMeta : [];
  const pendingMeta = Array.isArray(existingListing?.pendingEdit?.photoMeta)
    ? existingListing.pendingEdit.photoMeta
    : [];
  const metaList = [...liveMeta, ...pendingMeta];
  const slots = [];
  for (const photo of photos) {
    if (!photo) continue;
    if (typeof photo === 'string') {
      if (photo.startsWith('data:')) {
        slots.push(IS_CLOUD_MODE ? await uploadSingleCloudPhoto(photo) : { data: photo });
      } else {
        const matched = metaList.find(
          (m) => m && (m.url === photo || m.thumbUrl === photo || m.thumbnailUrl === photo)
        );
        if (matched?.id != null) {
          slots.push({ existingPhotoId: normalizePhotoIdForMode(matched.id) });
        } else if (IS_CLOUD_MODE) {
          slots.push(await uploadSingleCloudPhoto(photo));
        } else {
          const dataUrl = await assetOrUrlToDataUrl(photo);
          slots.push({ data: dataUrl });
        }
      }
    } else if (photo.uploadId) {
      slots.push({ uploadId: String(photo.uploadId) });
    } else if (photo.existingPhotoId != null) {
      slots.push({ existingPhotoId: normalizePhotoIdForMode(photo.existingPhotoId) });
    } else if (photo.data || photo.dataUrl) {
      slots.push(
        IS_CLOUD_MODE
          ? await uploadSingleCloudPhoto(photo.data || photo.dataUrl)
          : { data: photo.data || photo.dataUrl }
      );
    }
  }
  return slots;
}

function buildPublicQueryString(query = {}) {
  const params = new URLSearchParams();
  if (query.q && String(query.q).trim()) params.set('q', String(query.q).trim());
  if (query.search && String(query.search).trim()) params.set('q', String(query.search).trim());
  const cat = query.category ?? query.category_id;
  if (cat && cat !== 'All') params.set('category', String(cat));
  const subcat = query.subcategory ?? query.subcategory_id;
  if (subcat && subcat !== 'All') params.set('subcategory', String(subcat));
  const rawConditions = Array.isArray(query.conditions)
    ? query.conditions.map((c) => String(c).trim()).filter(Boolean)
    : query.condition && String(query.condition).trim()
    ? String(query.condition).split(',').map((c) => c.trim()).filter(Boolean)
    : [];
  if (rawConditions.length > 0) {
    params.set('condition', [...new Set(rawConditions)].join(','));
  }
  if (query.minPrice !== undefined && query.minPrice !== null && query.minPrice !== '') {
    params.set('minPrice', String(query.minPrice));
  }
  if (query.maxPrice !== undefined && query.maxPrice !== null && query.maxPrice !== '') {
    params.set('maxPrice', String(query.maxPrice));
  }
  if (query.meetupSpot && String(query.meetupSpot).trim()) params.set('meetupSpot', String(query.meetupSpot).trim());
  if (query.sellerId && String(query.sellerId).trim()) params.set('sellerId', String(query.sellerId).trim());
  if (query.sort && query.sort !== 'default') params.set('sort', String(query.sort));
  if (query.page) params.set('page', String(query.page));
  if (query.pageSize) params.set('pageSize', String(query.pageSize));
  return params.toString();
}

function mergeListingsById(primary = [], secondary = []) {
  const map = new Map();
  for (const item of secondary) {
    if (item?.id != null) map.set(String(item.id), item);
  }
  for (const item of primary) {
    if (item?.id != null) map.set(String(item.id), item);
  }
  return [...map.values()];
}

export const listingsApi = {
  async uploadPhoto(photo, { signal } = {}) {
    if (!IS_CLOUD_MODE) {
      return null;
    }
    return uploadSingleCloudPhoto(photo, { signal });
  },

  async deleteStagedPhoto(uploadId, { keepalive = false } = {}) {
    if (!IS_CLOUD_MODE || !uploadId) return false;
    try {
      await fetch(`/api/media/upload/${encodeURIComponent(String(uploadId))}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: {
          'X-Requested-With': 'UniMart'
        },
        keepalive
      });
      return true;
    } catch {
      return false;
    }
  },

  async getPublicListings(query = {}, { signal } = {}) {
    if (IS_DEMO_MODE) {
      const res = await demoListingsApi.getListings(query);
      const items = res.data || [];
      return {
        items,
        pagination: { page: 1, pageSize: items.length || 25, total: items.length, totalPages: 1 }
      };
    }

    const qs = buildPublicQueryString(query);
    const res = await apiRequest(`/api/listings${qs ? `?${qs}` : ''}`, { signal });
    const items = Array.isArray(res.items) ? res.items.map(normalizeBackendListing).filter(Boolean) : [];
    return {
      items,
      pagination: res.pagination || { page: 1, pageSize: 25, total: items.length, totalPages: 1 }
    };
  },

  async getMyListings({ signal } = {}) {
    if (IS_DEMO_MODE) {
      return { items: [] };
    }
    const res = await apiRequest('/api/listings/mine', { signal });
    const items = Array.isArray(res.items) ? res.items.map(normalizeBackendListing).filter(Boolean) : [];
    return { items };
  },

  async getListingsByIds(ids = [], { signal } = {}) {
    const cleanIds = [...new Set((ids || []).map((id) => String(id).trim()).filter(Boolean))].slice(0, 20);
    if (cleanIds.length === 0) return { items: [] };
    if (IS_DEMO_MODE) {
      const res = await demoListingsApi.getListings({});
      const idSet = new Set(cleanIds);
      return { items: (res.data || []).filter((item) => idSet.has(String(item.id)) && item.status === 'approved') };
    }
    const res = await apiRequest(`/api/listings?ids=${encodeURIComponent(cleanIds.join(','))}`, { signal });
    const items = Array.isArray(res.items) ? res.items.map(normalizeBackendListing).filter(Boolean) : [];
    return { items };
  },

  async getSellerPublicListings(sellerId, { excludeListingId = null, limit = 6, signal } = {}) {
    if (!sellerId) return { items: [] };
    if (IS_DEMO_MODE) {
      const res = await demoListingsApi.getListings({});
      const items = (res.data || []).filter(
        (item) =>
          item &&
          String(item.seller_id || item.sellerId) === String(sellerId) &&
          item.status === 'approved' &&
          (!excludeListingId || String(item.id) !== String(excludeListingId))
      );
      return { items: items.slice(0, limit) };
    }
    const params = new URLSearchParams({ limit: String(limit) });
    if (excludeListingId) params.set('excludeListingId', String(excludeListingId));
    const res = await apiRequest(`/api/sellers/${encodeURIComponent(sellerId)}/listings?${params.toString()}`, { signal });
    const items = Array.isArray(res.items) ? res.items.map(normalizeBackendListing).filter(Boolean) : [];
    return { items };
  },

  async getListings(params = {}, options = {}) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.getListings(params);
    }

    const { currentUser, studentMode = false, signal: optSignal, ...query } = params || {};
    const signal = options?.signal || optSignal;

    if (currentUser?.role === 'admin' && !studentMode) {
      const adminPage = await listingsApi.getAdminListings(
        { status: 'all', page: 1, pageSize: 50, ...query },
        { signal }
      );
      return { data: adminPage.items, pagination: adminPage.pagination };
    }

    const publicPromise = listingsApi.getPublicListings({ pageSize: 50, ...query }, { signal });
    const minePromise = currentUser?.id ? listingsApi.getMyListings({ signal }) : Promise.resolve({ items: [] });

    const [pubRes, mineRes] = await Promise.all([publicPromise, minePromise]);
    return {
      data: mergeListingsById(mineRes.items, pubRes.items),
      pagination: pubRes.pagination
    };
  },

  async getListingById(id, currentUser, { signal } = {}) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.getListingById(id, currentUser);
    }
    const res = await apiRequest(`/api/listings/${encodeURIComponent(id)}`, { signal });
    return { data: normalizeBackendListing(res.listing) };
  },

  async createListing(data, currentUser) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.createListing(data, currentUser);
    }
    if (!currentUser) {
      throw new Error('Authentication required to publish a listing.');
    }

    const photos = await toFullPhotoUploads(data.photos || []);
    const payload = {
      title: (data.title || '').trim(),
      description: (data.description || '').trim(),
      category_id: data.category_id,
      subcategory_id: data.subcategory_id || null,
      condition: data.condition || data.item_condition,
      price: Number(data.price),
      origPrice: data.origPrice !== null && data.origPrice !== undefined && data.origPrice !== ''
        ? Number(data.origPrice)
        : null,
      meetupSpot: (data.meetupSpot || data.notes || data.meetup_spot || '').trim(),
      hasNotes: Boolean(data.hasNotes ?? data.has_notes),
      ...(data.clientRequestId ? { clientRequestId: String(data.clientRequestId).trim() } : {}),
      photos
    };

    const res = await apiRequest('/api/listings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return {
      data: normalizeBackendListing(res.listing),
      message: res.message || 'Listing submitted for campus admin approval.'
    };
  },

  async updateListing(id, updates, currentUser) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.updateListing(id, updates, currentUser);
    }
    if (!currentUser) {
      throw new Error('Authentication required to update listings.');
    }

    const existing = updates.existingListing || (await listingsApi.getListingById(id, currentUser)).data;
    const expectedListingVersion = Number(updates.expectedListingVersion ?? existing?.version);
    const status = existing?.status;

    // 1. Live availability transitions: Sold / Relist
    if (updates.status === 'sold' && status === 'approved') {
      const res = await apiRequest(`/api/listings/${encodeURIComponent(id)}/sold`, {
        method: 'POST',
        body: JSON.stringify({ expectedListingVersion })
      });
      return {
        data: normalizeBackendListing(res.listing),
        editType: 'status_only',
        message: res.message || 'Listing marked as Sold.'
      };
    }

    if (updates.status === 'approved' && status === 'sold') {
      const res = await apiRequest(`/api/listings/${encodeURIComponent(id)}/relist`, {
        method: 'POST',
        body: JSON.stringify({ expectedListingVersion })
      });
      return {
        data: normalizeBackendListing(res.listing),
        editType: 'status_only',
        message: res.message || 'Listing relisted.'
      };
    }

    // 2. Rejected listing resubmission (edits + photos -> back to pending review)
    if (status === 'rejected') {
      const photos = Array.isArray(updates.photos)
        ? await toFullPhotoUploads(updates.photos, existing)
        : undefined;
      const body = {
        expectedListingVersion,
        title: updates.title !== undefined ? updates.title.trim() : existing.title,
        description: updates.description !== undefined ? updates.description.trim() : existing.description,
        category_id: updates.category_id ?? existing.category_id,
        subcategory_id: updates.subcategory_id !== undefined ? updates.subcategory_id : existing.subcategory_id,
        condition: updates.condition || updates.item_condition || existing.condition,
        price: updates.price !== undefined ? Number(updates.price) : Number(existing.price),
        origPrice: updates.origPrice !== undefined
          ? (updates.origPrice !== null && updates.origPrice !== '' ? Number(updates.origPrice) : null)
          : existing.origPrice,
        meetupSpot: (updates.notes ?? updates.meetupSpot ?? updates.meetup_spot ?? existing.meetupSpot ?? '').trim(),
        hasNotes: updates.hasNotes !== undefined ? Boolean(updates.hasNotes) : Boolean(existing.hasNotes),
        ...(photos ? { photos } : {})
      };
      const res = await apiRequest(`/api/listings/${encodeURIComponent(id)}/resubmit`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      return {
        data: normalizeBackendListing(res.listing),
        editType: 'resubmission',
        message: res.message || 'Listing resubmitted for admin approval!'
      };
    }

    // 3. Pending (never yet approved) listing edited in place
    if (status === 'pending') {
      const clearOriginalPrice =
        updates.origPrice !== undefined &&
        (updates.origPrice === null || updates.origPrice === '') &&
        existing.origPrice != null;
      const body = {
        version: expectedListingVersion,
        ...(updates.title !== undefined ? { title: updates.title.trim() } : {}),
        ...(updates.description !== undefined ? { description: updates.description.trim() } : {}),
        ...(updates.category_id !== undefined ? { category_id: updates.category_id } : {}),
        ...(updates.subcategory_id !== undefined ? { subcategory_id: updates.subcategory_id || '' } : {}),
        ...(updates.condition !== undefined || updates.item_condition !== undefined
          ? { condition: updates.condition || updates.item_condition }
          : {}),
        ...(updates.price !== undefined ? { price: Number(updates.price) } : {}),
        ...(clearOriginalPrice
          ? { clearOriginalPrice: true }
          : updates.origPrice !== undefined && updates.origPrice !== ''
          ? { origPrice: Number(updates.origPrice) }
          : {}),
        ...(updates.notes !== undefined || updates.meetupSpot !== undefined || updates.meetup_spot !== undefined
          ? { meetupSpot: String(updates.notes ?? updates.meetupSpot ?? updates.meetup_spot ?? '').trim() }
          : {}),
        ...(updates.hasNotes !== undefined || updates.has_notes !== undefined
          ? { hasNotes: Boolean(updates.hasNotes ?? updates.has_notes) }
          : {})
      };
      const res = await apiRequest(`/api/listings/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body)
      });
      return {
        data: normalizeBackendListing(res.listing),
        editType: 'pending_resubmission',
        message: res.message || 'Listing updated.'
      };
    }

    // 4. Approved / Sold listing: separate live whole-rupee price update vs moderated content/photo proposal
    const currentPrice = Number(existing.price);
    const nextPrice = updates.price !== undefined ? Number(updates.price) : currentPrice;
    const priceChanged = updates.price !== undefined && nextPrice !== currentPrice;

    const currentOrig = existing.origPrice != null ? Number(existing.origPrice) : null;
    const nextOrig = updates.origPrice !== undefined
      ? (updates.origPrice !== null && updates.origPrice !== '' ? Number(updates.origPrice) : null)
      : currentOrig;
    const origPriceChanged = updates.origPrice !== undefined && nextOrig !== currentOrig;
    const clearOriginalPrice = origPriceChanged && nextOrig === null;

    const existingPhotos = Array.isArray(existing.photos) ? existing.photos : [];
    const proposedPhotosList = Array.isArray(updates.photos) ? updates.photos : existingPhotos;
    const photosChanged =
      proposedPhotosList.length !== existingPhotos.length ||
      proposedPhotosList.some((p, idx) => p !== existingPhotos[idx]);

    const nonPriceChanged =
      (updates.title !== undefined && updates.title.trim() !== (existing.title || '').trim()) ||
      (updates.description !== undefined && updates.description.trim() !== (existing.description || '').trim()) ||
      (updates.category_id !== undefined && String(updates.category_id) !== String(existing.category_id)) ||
      (updates.subcategory_id !== undefined && (updates.subcategory_id || null) !== (existing.subcategory_id || null)) ||
      ((updates.condition || updates.item_condition) !== undefined &&
        (updates.condition || updates.item_condition) !== existing.condition) ||
      ((updates.notes ?? updates.meetupSpot ?? updates.meetup_spot) !== undefined &&
        String(updates.notes ?? updates.meetupSpot ?? updates.meetup_spot ?? '').trim() !==
          String(existing.meetupSpot || '').trim()) ||
      ((updates.hasNotes ?? updates.has_notes) !== undefined &&
        Boolean(updates.hasNotes ?? updates.has_notes) !== Boolean(existing.hasNotes)) ||
      photosChanged;

    if (!priceChanged && !origPriceChanged && !nonPriceChanged) {
      return { data: existing, editType: 'no_change', message: 'No changes detected' };
    }

    let latestListing = existing;
    let workingVersion = expectedListingVersion;
    const pricePatched = priceChanged || origPriceChanged;

    if (pricePatched) {
      const patchRes = await apiRequest(`/api/listings/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          version: workingVersion,
          price: nextPrice,
          ...(clearOriginalPrice
            ? { clearOriginalPrice: true }
            : nextOrig !== null
            ? { origPrice: nextOrig }
            : {})
        })
      });
      latestListing = normalizeBackendListing(patchRes.listing);
      workingVersion = latestListing.version;
    }

    if (!nonPriceChanged) {
      return {
        data: latestListing,
        editType: 'price_only',
        message: 'Price updated live!'
      };
    }

    try {
      const proposalSlots = photosChanged
        ? await toPendingEditPhotoSlots(proposedPhotosList, latestListing)
        : undefined;

      const clearSubcategory =
        updates.subcategory_id !== undefined && !updates.subcategory_id && Boolean(latestListing.subcategory_id);

      const proposalBody = {
        expectedListingVersion: workingVersion,
        ...(latestListing.proposalVersion != null ? { expectedProposalVersion: latestListing.proposalVersion } : {}),
        ...(updates.title !== undefined ? { title: updates.title.trim() } : {}),
        ...(updates.description !== undefined ? { description: updates.description.trim() } : {}),
        ...(updates.category_id !== undefined ? { category_id: updates.category_id } : {}),
        ...(clearSubcategory
          ? { clearSubcategory: true }
          : updates.subcategory_id !== undefined
          ? { subcategory_id: updates.subcategory_id }
          : {}),
        ...(updates.condition || updates.item_condition ? { condition: updates.condition || updates.item_condition } : {}),
        ...(updates.notes !== undefined || updates.meetupSpot !== undefined || updates.meetup_spot !== undefined
          ? { meetupSpot: String(updates.notes ?? updates.meetupSpot ?? updates.meetup_spot ?? '').trim() }
          : {}),
        ...(updates.hasNotes !== undefined || updates.has_notes !== undefined
          ? { hasNotes: Boolean(updates.hasNotes ?? updates.has_notes) }
          : {}),
        ...(proposalSlots ? { photos: proposalSlots } : {})
      };

      const propRes = await apiRequest(`/api/listings/${encodeURIComponent(id)}/pending-edit`, {
        method: 'POST',
        body: JSON.stringify(proposalBody)
      });
      return {
        data: normalizeBackendListing(propRes.listing),
        editType: 'pending_approval',
        priceAlsoUpdated: pricePatched,
        message: propRes.message || 'Edits submitted to admin for approval.'
      };
    } catch (proposalErr) {
      if (pricePatched && latestListing) {
        const wrapped = proposalErr instanceof Error
          ? proposalErr
          : new Error('Content edits could not be submitted.');
        wrapped.partialUpdate = {
          updatedListing: latestListing,
          priceUpdated: true,
          updatedPrice: latestListing.price,
          updatedOrigPrice: latestListing.origPrice,
          updatedVersion: latestListing.version,
          failedStage: 'pending_edit',
          proposalMessage: wrapped.message
        };
        throw wrapped;
      }
      throw proposalErr;
    }
  },

  async deleteListing(id, currentUser, options = {}) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.deleteListing(id, currentUser);
    }
    const version = Number(options.version ?? options.expectedListingVersion);
    const qs = Number.isFinite(version) && version >= 1 ? `?version=${encodeURIComponent(version)}` : '';
    await apiRequest(`/api/listings/${encodeURIComponent(id)}${qs}`, {
      method: 'DELETE'
    });
    return { success: true, id: String(id), message: 'Listing deleted.' };
  },

  async getAdminSummary({ signal } = {}) {
    if (IS_DEMO_MODE) return { summary: null };
    const res = await apiRequest('/api/admin/summary', { signal });
    return { summary: res.summary || null };
  },

  async getAdminListings(query = {}, { signal } = {}) {
    if (IS_DEMO_MODE) {
      const res = await demoListingsApi.getListings(query);
      const items = res.data || [];
      return {
        items,
        pagination: { page: 1, pageSize: items.length || 25, total: items.length, totalPages: 1 }
      };
    }

    const params = new URLSearchParams();
    if (query.status && query.status !== 'All') params.set('status', String(query.status));
    if (query.category && query.category !== 'All') params.set('category', String(query.category));
    if (query.q && String(query.q).trim()) params.set('q', String(query.q).trim());
    if (query.sort && query.sort !== 'default') params.set('sort', String(query.sort));
    if (query.page) params.set('page', String(query.page));
    if (query.pageSize) params.set('pageSize', String(query.pageSize));

    const qs = params.toString();
    const res = await apiRequest(`/api/admin/listings${qs ? `?${qs}` : ''}`, { signal });
    const items = Array.isArray(res.items) ? res.items.map(normalizeBackendListing).filter(Boolean) : [];
    return {
      items,
      pagination: res.pagination || { page: 1, pageSize: 25, total: items.length, totalPages: 1 }
    };
  },

  async getAdminListingById(id, { signal } = {}) {
    if (IS_DEMO_MODE) return { data: null };
    const res = await apiRequest(`/api/admin/listings/${encodeURIComponent(id)}`, { signal });
    return { data: normalizeBackendListing(res.listing) };
  },

  async approveListing(id, currentUser, options = {}) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.approveListing(id, currentUser, options);
    }

    const expectedListingVersion = Number(options.expectedListingVersion);
    const hasPendingEdit = Boolean(options.hasPendingEdit);
    const expectedProposalVersion = options.expectedProposalVersion != null ? Number(options.expectedProposalVersion) : null;

    const endpoint = hasPendingEdit
      ? `/api/admin/listings/${encodeURIComponent(id)}/pending-edit/approve`
      : `/api/admin/listings/${encodeURIComponent(id)}/approve`;

    const body = hasPendingEdit
      ? { expectedListingVersion, expectedProposalVersion }
      : { expectedListingVersion };

    const res = await apiRequest(endpoint, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    return {
      data: normalizeBackendListing(res.listing),
      message: res.message || 'Listing approved!'
    };
  },

  async rejectListing(id, currentUser, options = {}) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.rejectListing(id, currentUser, options);
    }

    const expectedListingVersion = Number(options.expectedListingVersion);
    const hasPendingEdit = Boolean(options.hasPendingEdit);
    const expectedProposalVersion = options.expectedProposalVersion != null ? Number(options.expectedProposalVersion) : null;
    const reason = String(options.reason || '').trim();

    const endpoint = hasPendingEdit
      ? `/api/admin/listings/${encodeURIComponent(id)}/pending-edit/reject`
      : `/api/admin/listings/${encodeURIComponent(id)}/reject`;

    const body = hasPendingEdit
      ? { expectedListingVersion, expectedProposalVersion, reason }
      : { expectedListingVersion, reason };

    const res = await apiRequest(endpoint, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    return {
      data: normalizeBackendListing(res.listing),
      message: res.message || 'Listing rejected.'
    };
  },

  async removeListing(id, currentUser, options = {}) {
    if (IS_DEMO_MODE) {
      return demoListingsApi.deleteListing(id, currentUser);
    }
    const expectedListingVersion = Number(options.expectedListingVersion);
    const reason = String(options.reason || '').trim();
    const res = await apiRequest(`/api/admin/listings/${encodeURIComponent(id)}/remove`, {
      method: 'POST',
      body: JSON.stringify({ expectedListingVersion, reason })
    });
    return {
      removed: true,
      id: String(res.id ?? id),
      message: res.message || 'Listing removed by admin.'
    };
  },

  async getSellerAnalytics(user, { myListings = [], signal } = {}) {
    if (!user?.id) {
      return { overview: null, dailyTrend: [], listings: [] };
    }
    if (IS_DEMO_MODE) {
      const days = [];
      const now = Date.now();
      for (let i = 6; i >= 0; i -= 1) {
        days.push(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
      }
      let viewsRaw = {};
      try {
        viewsRaw = JSON.parse(localStorage.getItem('unimart_demo_analytics_views_v1') || '{}') || {};
      } catch {
        viewsRaw = {};
      }
      const dayTotals = new Map(days.map((d) => [d, 0]));
      let totalViews = 0;
      const listingRows = myListings.map((item) => {
        const entry = viewsRaw[String(item.id)] || {};
        const vCount = Number(entry.total || 0);
        totalViews += vCount;
        for (const d of days) {
          dayTotals.set(d, dayTotals.get(d) + Number(entry.byDay?.[d] || 0));
        }
        return {
          id: String(item.id),
          title: item.title,
          status: item.status || 'approved',
          price: Number(item.price || 0),
          createdAt: item.created_at || item.createdAt || null,
          viewCount: vCount,
          wishlistCount: Number(item.wishlistCount || 0),
          enquiryCount: Number(item.enquiryCount || 0)
        };
      });
      return {
        overview: {
          totalListings: myListings.length,
          approvedListings: myListings.filter((i) => i.status === 'approved').length,
          pendingListings: myListings.filter((i) => i.status === 'pending').length,
          rejectedListings: myListings.filter((i) => i.status === 'rejected').length,
          soldListings: myListings.filter((i) => i.status === 'sold').length,
          totalViews,
          totalWishlistSaves: listingRows.reduce((s, r) => s + r.wishlistCount, 0),
          totalEnquiries: listingRows.reduce((s, r) => s + r.enquiryCount, 0),
          sellerRatingAvg: 0,
          sellerRatingCount: 0,
          analyticsStartedAt: new Date().toISOString().slice(0, 10),
          dedupWindowHours: 6
        },
        dailyTrend: days.map((date) => ({ date, views: dayTotals.get(date) || 0 })),
        listings: listingRows
      };
    }

    return apiRequest('/api/listings/mine/analytics', { signal });
  },

  async recordListingView(listingId, { user = null } = {}) {
    if (!listingId || typeof window === 'undefined') return { counted: false };
    const lid = String(listingId);
    const dedupKey = `unimart_detail_viewed_v1_${lid}`;
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

    try {
      const prev = Number(sessionStorage.getItem(dedupKey) || 0);
      if (prev && Date.now() - prev < SIX_HOURS_MS) {
        return { counted: false, reason: 'CLIENT_SESSION_DEDUP' };
      }
      sessionStorage.setItem(dedupKey, String(Date.now()));
    } catch {
      // continue if sessionStorage unavailable
    }

    if (IS_DEMO_MODE) {
      try {
        const today = new Date().toISOString().slice(0, 10);
        const all = JSON.parse(localStorage.getItem('unimart_demo_analytics_views_v1') || '{}') || {};
        const cur = all[lid] || { total: 0, byDay: {} };
        cur.total = Number(cur.total || 0) + 1;
        cur.byDay = cur.byDay || {};
        cur.byDay[today] = Number(cur.byDay[today] || 0) + 1;
        all[lid] = cur;
        localStorage.setItem('unimart_demo_analytics_views_v1', JSON.stringify(all));
      } catch {
        // ignore
      }
      return { counted: true };
    }

    let viewerKey = null;
    if (!user?.id) {
      try {
        viewerKey = sessionStorage.getItem('unimart_view_sess_v1');
        if (!viewerKey) {
          viewerKey =
            typeof crypto !== 'undefined' && crypto.randomUUID
              ? crypto.randomUUID().replace(/-/g, '')
              : `vk_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
          sessionStorage.setItem('unimart_view_sess_v1', viewerKey);
        }
      } catch {
        viewerKey = null;
      }
    }

    try {
      return await apiRequest(`/api/listings/${encodeURIComponent(lid)}/view`, {
        method: 'POST',
        body: JSON.stringify(viewerKey ? { viewerKey } : {})
      });
    } catch {
      return { counted: false };
    }
  }
};

export default listingsApi;
