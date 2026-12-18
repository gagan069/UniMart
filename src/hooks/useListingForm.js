import { useState, useRef, useEffect, useCallback } from 'react';
import { categories } from '../lib/categories.js';
import { CATEGORY_THEME_MAP, MEETUP_OPTIONS, resolveCategoryId } from '../lib/constants.js';
import { canManageListing } from '../lib/permissions.js';
import { IS_DEMO_MODE, IS_CLOUD_MODE } from '../lib/demoMode.js';
import { listingsApi } from '../api/listingsApi.js';
import {
  createListing,
  updateListing as updateListingAction,
  getActionErrorMessage
} from '../store/slices/listingsSlice.js';

const MAX_UPLOAD_CONCURRENCY = 2;

const INITIAL_FORM_DATA = {
  title: '',
  category_id: '',
  subcategory_id: null,
  price: '',
  origPrice: '',
  condition: '',
  hasNotes: false,
  meetupSpot: '',
  customMeetupSpot: '',
  description: '',
  photos: []
};

export function useListingForm({ user, productList = [], dispatch, setAdminAlert, onNotify, onMutationSuccess }) {
  const [isSellModalOpen, setIsSellModalOpen] = useState(false);
  const [currentStep, setCurrentStep] = useState(1);
  const [isEditing, setIsEditing] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [isPublishedSuccess, setIsPublishedSuccess] = useState(false);
  const [editResultType, setEditResultType] = useState('price_only');
  const [isDragging, setIsDragging] = useState(false);
  const [isConditionOpen, setIsConditionOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isWaitingForUploads, setIsWaitingForUploads] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [photoItems, setPhotoItems] = useState([]);

  const fileInputRef = useRef(null);
  const conditionDropdownRef = useRef(null);
  const isSubmittingRef = useRef(false);
  const draftClientRequestIdRef = useRef(null);
  const autoCloseTimerRef = useRef(null);
  const editingItemRef = useRef(null);
  const photoItemsRef = useRef([]);
  const formGenerationRef = useRef(0);
  const removedLocalIdsRef = useRef(new Set());
  const objectUrlsRef = useRef(new Set());
  const activeUploadCountRef = useRef(0);
  const uploadWaitersRef = useRef([]);

  const [formData, setFormData] = useState({
    ...INITIAL_FORM_DATA,
    seller: user?.name || 'Campus Student'
  });
  const [formErrors, setFormErrors] = useState({});
  const [, setTouchedFields] = useState({});

  const syncPhotoItems = useCallback((updater) => {
    const next = typeof updater === 'function' ? updater(photoItemsRef.current) : updater;
    photoItemsRef.current = next;
    setPhotoItems(next);
    setFormData((fPrev) => ({
      ...fPrev,
      photos: next.map((p) => p.previewUrl)
    }));
  }, []);

  const revokeTrackedUrl = useCallback((url) => {
    if (url && typeof url === 'string' && url.startsWith('blob:')) {
      objectUrlsRef.current.delete(url);
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
  }, []);

  const cleanupUnattachedUploads = useCallback((itemsToClean, { keepalive = false } = {}) => {
    if (!Array.isArray(itemsToClean)) return;
    for (const item of itemsToClean) {
      if (item?.abortController) {
        try {
          item.abortController.abort();
        } catch {
          // Ignore abort errors
        }
      }
      if (item?.objectUrl) {
        revokeTrackedUrl(item.objectUrl);
      }
      if (item?.uploadId && !item?.attached) {
        listingsApi.deleteStagedPhoto(item.uploadId, { keepalive });
      }
    }
  }, [revokeTrackedUrl]);

  const notifyUploadWaitersIfIdle = useCallback(() => {
    const hasActive = photoItemsRef.current.some(
      (p) => p.status === 'queued' || p.status === 'processing' || p.status === 'uploading'
    );
    if (!hasActive && uploadWaitersRef.current.length > 0) {
      const waiters = uploadWaitersRef.current.splice(0);
      waiters.forEach((resolve) => resolve());
    }
  }, []);

  const waitForActiveUploads = useCallback(() => {
    const hasActive = photoItemsRef.current.some(
      (p) => p.status === 'queued' || p.status === 'processing' || p.status === 'uploading'
    );
    if (!hasActive) return Promise.resolve();
    return new Promise((resolve) => {
      uploadWaitersRef.current.push(resolve);
    });
  }, []);

  const resetForm = useCallback(({ skipStagedCleanup = false } = {}) => {
    if (autoCloseTimerRef.current) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
    formGenerationRef.current += 1;
    if (!skipStagedCleanup) {
      cleanupUnattachedUploads(photoItemsRef.current);
    } else {
      for (const item of photoItemsRef.current) {
        if (item?.objectUrl) revokeTrackedUrl(item.objectUrl);
      }
    }
    removedLocalIdsRef.current.clear();
    activeUploadCountRef.current = 0;
    photoItemsRef.current = [];
    setPhotoItems([]);
    setIsWaitingForUploads(false);
    const waiters = uploadWaitersRef.current.splice(0);
    waiters.forEach((resolve) => resolve());

    setCurrentStep(1);
    setIsEditing(false);
    setEditingId(null);
    setIsPublishedSuccess(false);
    setIsDragging(false);
    setIsConditionOpen(false);
    setSubmitError('');
    draftClientRequestIdRef.current = null;
    setFormData({
      ...INITIAL_FORM_DATA,
      seller: user?.name || 'Campus Student'
    });
    setFormErrors({});
    setTouchedFields({});
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [cleanupUnattachedUploads, revokeTrackedUrl, user]);

  const [prevUserId, setPrevUserId] = useState(() => user?.id || null);
  const currentUserId = user?.id || null;

  // Immediately clear modal state if user signs out or switches accounts
  if (currentUserId !== prevUserId) {
    setPrevUserId(currentUserId);
    setPhotoItems([]);
    setIsWaitingForUploads(false);
    if (isSellModalOpen) {
      setIsSellModalOpen(false);
    }
    if (isSubmitting) {
      setIsSubmitting(false);
    }
  }

  useEffect(() => {
    formGenerationRef.current += 1;
    cleanupUnattachedUploads(photoItemsRef.current);
    photoItemsRef.current = [];
  }, [currentUserId, cleanupUnattachedUploads]);

  // Full reset whenever modal closes (blocked cleanly while async submission is in progress)
  const closeSellModal = useCallback(({ skipStagedCleanup = false } = {}) => {
    if (isSubmittingRef.current) return;
    setIsSellModalOpen(false);
    resetForm({ skipStagedCleanup });
  }, [resetForm]);

  useEffect(() => {
    const trackedUrls = objectUrlsRef.current;
    const handlePageHide = () => {
      const staged = photoItemsRef.current.filter((p) => p?.uploadId && !p?.attached);
      if (staged.length > 0) {
        cleanupUnattachedUploads(staged, { keepalive: true });
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      if (autoCloseTimerRef.current) {
        clearTimeout(autoCloseTimerRef.current);
      }
      const remaining = photoItemsRef.current.filter((p) => p?.uploadId && !p?.attached);
      if (remaining.length > 0) {
        cleanupUnattachedUploads(remaining, { keepalive: true });
      }
      for (const url of trackedUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      }
      trackedUrls.clear();
    };
  }, [cleanupUnattachedUploads]);

  // Open modal with login check
  const openSellModal = useCallback(() => {
    if (!user) {
      if (setAdminAlert) {
        setAdminAlert({
          type: 'danger',
          text: 'Please sign in with your college account to sell an item.'
        });
      }
      return false;
    }
    resetForm();
    setIsSellModalOpen(true);
    return true;
  }, [user, resetForm, setAdminAlert]);

  // Close condition dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (conditionDropdownRef.current && !conditionDropdownRef.current.contains(e.target)) {
        setIsConditionOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const validateField = (field, value, allData = formData) => {
    let error = '';
    switch (field) {
      case 'title': {
        const trimmed = (value || '').trim();
        const alnumCount = (trimmed.match(/[a-zA-Z0-9]/g) || []).length;
        if (!trimmed) {
          error = 'Item title is required.';
        } else if (trimmed.length < 2) {
          error = 'Title must be at least 2 characters.';
        } else if (alnumCount < 2 || !/[a-zA-Z]/.test(trimmed)) {
          error = 'Title must include at least 2 letters/numbers and 1 letter.';
        } else if (trimmed.length > 80) {
          error = 'Title cannot exceed 80 characters.';
        }
        break;
      }
      case 'category_id': {
        if (!value) error = 'Please select a category.';
        break;
      }
      case 'price': {
        const num = Number(value);
        if (value === '' || value === null || value === undefined || String(value).trim() === '') {
          error = 'Price is required.';
        } else if (!Number.isFinite(num) || num <= 0) {
          error = 'Price must be greater than 0.';
        } else if (!Number.isInteger(num)) {
          error = 'Please enter a whole rupee amount (no decimals).';
        } else if (num > 100000) {
          error = 'Price cannot exceed ₹1,00,000.';
        }
        break;
      }
      case 'origPrice': {
        const raw = value === null || value === undefined ? '' : String(value).trim();
        if (raw !== '') {
          const num = Number(raw);
          const sellPriceNum = Number(allData.price);
          if (!Number.isFinite(num) || num <= 0) {
            error = 'Original price must be greater than 0.';
          } else if (!Number.isInteger(num)) {
            error = 'Original price must be a whole rupee amount (no decimals).';
          } else if (num > 200000) {
            error = 'Original price cannot exceed ₹2,00,000.';
          } else if (Number.isFinite(sellPriceNum) && sellPriceNum > 0 && num <= sellPriceNum) {
            error = 'Original MRP must be greater than your selling price.';
          }
        }
        break;
      }
      case 'condition': {
        if (!value) error = 'Please select item condition.';
        break;
      }
      case 'meetupSpot': {
        if (!value) error = 'Please choose a meetup spot.';
        break;
      }
      case 'customMeetupSpot': {
        if (allData.meetupSpot === 'Other') {
          const trimmed = (value || '').trim();
          if (!trimmed) {
            error = 'Please specify your custom meetup spot.';
          } else if (trimmed.length < 3) {
            error = 'Spot must be at least 3 characters.';
          } else if (trimmed.length > 50) {
            error = 'Spot cannot exceed 50 characters.';
          }
        }
        break;
      }
      case 'description': {
        const trimmed = (value || '').trim();
        if (!trimmed) {
          error = 'Description is required.';
        } else if (trimmed.length < 20) {
          error = `Description must be at least 20 characters (currently ${trimmed.length}).`;
        } else if (trimmed.length > 1000) {
          error = 'Description cannot exceed 1000 characters.';
        }
        break;
      }
      default:
        break;
    }
    return error;
  };

  const handleFieldChange = (field, value) => {
    setFormData((prev) => {
      const updated = { ...prev, [field]: value };
      const err = validateField(field, value, updated);
      const nextErrors = { [field]: err };
      if (field === 'price' && String(updated.origPrice ?? '').trim() !== '') {
        nextErrors.origPrice = validateField('origPrice', updated.origPrice, updated);
      }
      setFormErrors((prevErr) => ({ ...prevErr, ...nextErrors }));
      return updated;
    });
  };

  const handleBlur = (field) => {
    setTouchedFields((prev) => ({ ...prev, [field]: true }));
    const err = validateField(field, formData[field]);
    setFormErrors((prev) => ({ ...prev, [field]: err }));
  };

  const handleCategoryChange = (e) => {
    const val = e.target.value;
    setFormData((prev) => ({
      ...prev,
      category_id: val,
      subcategory_id: null,
      hasNotes: val === 'books-notes' ? prev.hasNotes : false
    }));
    const err = validateField('category_id', val);
    setFormErrors((prev) => ({ ...prev, category_id: err }));
  };

  const handleSelectCondition = (val) => {
    setFormData((prev) => ({ ...prev, condition: val }));
    setIsConditionOpen(false);
    const err = validateField('condition', val);
    setFormErrors((prev) => ({ ...prev, condition: err }));
  };

  const handleMeetupChange = (e) => {
    const val = e.target.value;
    setFormData((prev) => ({
      ...prev,
      meetupSpot: val,
      customMeetupSpot: val === 'Other' ? prev.customMeetupSpot : ''
    }));
    const err = validateField('meetupSpot', val);
    setFormErrors((prev) => ({ ...prev, meetupSpot: err }));
  };

  const handleNextStep = (e) => {
    e.preventDefault();
    const fieldsToValidate = ['title', 'category_id', 'price', 'origPrice', 'condition', 'meetupSpot', 'description'];
    if (formData.meetupSpot === 'Other') {
      fieldsToValidate.push('customMeetupSpot');
    }

    const errors = {};
    let hasError = false;
    fieldsToValidate.forEach((f) => {
      const err = validateField(f, formData[f]);
      if (err) {
        errors[f] = err;
        hasError = true;
      }
    });

    // Guard category/subcategory pair compatibility
    const selectedCat = categories.find((c) => c.id === formData.category_id);
    if (selectedCat && formData.subcategory_id) {
      const isValidSubcat = selectedCat.subcategories.some((s) => s.id === formData.subcategory_id);
      if (!isValidSubcat) {
        setFormData((prev) => ({ ...prev, subcategory_id: null }));
      }
    }

    setFormErrors(errors);
    if (!hasError) {
      setSubmitError('');
      setCurrentStep(2);
    }
  };

  const processUploadQueue = useCallback(() => {
    const activeGen = formGenerationRef.current;

    const startNext = () => {
      if (formGenerationRef.current !== activeGen) return;
      while (activeUploadCountRef.current < MAX_UPLOAD_CONCURRENCY) {
        const nextItem = photoItemsRef.current.find((p) => p.status === 'queued');
        if (!nextItem) break;

        activeUploadCountRef.current += 1;
        const localId = nextItem.localId;
        const abortController = new AbortController();

        syncPhotoItems((prev) =>
          prev.map((p) =>
            p.localId === localId
              ? { ...p, status: p.compressedDataUrl ? 'uploading' : 'processing', error: '', abortController }
              : p
          )
        );

        (async () => {
          try {
            let dataUrl = nextItem.compressedDataUrl;
            if (!dataUrl) {
              const { compressImage } = await import('../lib/imageCompressor.js');
              dataUrl = await compressImage(nextItem.sourceFile);
              if (
                formGenerationRef.current !== activeGen ||
                removedLocalIdsRef.current.has(localId) ||
                abortController.signal.aborted
              ) {
                return;
              }
              if (nextItem.objectUrl) {
                revokeTrackedUrl(nextItem.objectUrl);
              }
              syncPhotoItems((prev) =>
                prev.map((p) =>
                  p.localId === localId
                    ? {
                        ...p,
                        previewUrl: dataUrl,
                        objectUrl: null,
                        compressedDataUrl: dataUrl,
                        status: IS_CLOUD_MODE ? 'uploading' : 'uploaded'
                      }
                    : p
                )
              );
            }

            if (!IS_CLOUD_MODE) {
              return;
            }

            const uploaded = await listingsApi.uploadPhoto(dataUrl, { signal: abortController.signal });
            const uploadId = uploaded?.uploadId ? String(uploaded.uploadId) : null;

            if (
              formGenerationRef.current !== activeGen ||
              removedLocalIdsRef.current.has(localId) ||
              abortController.signal.aborted
            ) {
              if (uploadId) {
                listingsApi.deleteStagedPhoto(uploadId);
              }
              return;
            }

            syncPhotoItems((prev) =>
              prev.map((p) =>
                p.localId === localId
                  ? { ...p, status: 'uploaded', uploadId, error: '', abortController: null }
                  : p
              )
            );
          } catch (err) {
            if (
              err?.name === 'AbortError' ||
              formGenerationRef.current !== activeGen ||
              removedLocalIdsRef.current.has(localId)
            ) {
              return;
            }
            const errMsg = err?.message || `Failed to upload "${nextItem.fileName || 'photo'}".`;
            syncPhotoItems((prev) =>
              prev.map((p) =>
                p.localId === localId
                  ? { ...p, status: 'failed', error: errMsg, abortController: null }
                  : p
              )
            );
          } finally {
            activeUploadCountRef.current = Math.max(0, activeUploadCountRef.current - 1);
            notifyUploadWaitersIfIdle();
            startNext();
          }
        })();
      }
      notifyUploadWaitersIfIdle();
    };

    startNext();
  }, [notifyUploadWaitersIfIdle, revokeTrackedUrl, syncPhotoItems]);

  const handlePhotoFiles = async (files) => {
    if (!files || files.length === 0) return;
    const currentItems = photoItemsRef.current;
    const remainingSlots = 4 - currentItems.length;

    if (remainingSlots <= 0) {
      setFormErrors((prev) => ({
        ...prev,
        photos: 'Maximum 4 photos allowed per listing.'
      }));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    const totalSelected = files.length;
    const filesToLoad = Array.from(files).slice(0, remainingSlots);
    const truncatedCount = totalSelected - filesToLoad.length;

    const { MAX_UPLOAD_SIZE_BYTES, createHeicUnsupportedError, isHeicOrHeifFile } = await import(
      '../lib/imageCompressor.js'
    );

    const newEntries = [];
    const errors = [];
    let skippedDuplicate = false;

    if (truncatedCount > 0) {
      errors.push(
        `Only ${filesToLoad.length} of ${totalSelected} selected photos were added (maximum 4 photos per listing).`
      );
    }

    for (const file of filesToLoad) {
      if (!file) continue;
      if (await isHeicOrHeifFile(file)) {
        errors.push(createHeicUnsupportedError().message);
        continue;
      }
      const mime = String(file.type || '').toLowerCase();
      if (!mime.startsWith('image/') || !['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) {
        errors.push(`"${file.name || 'File'}" uses an unsupported image format. Use JPG, PNG, or WebP.`);
        continue;
      }
      if (typeof file.size === 'number' && file.size > MAX_UPLOAD_SIZE_BYTES) {
        errors.push(`"${file.name}" exceeds the 15 MB size limit.`);
        continue;
      }

      const fileSig = `${file.name}:${file.size}:${file.lastModified}`;
      const isDup =
        currentItems.some((p) => p.fileSig && p.fileSig === fileSig) ||
        newEntries.some((p) => p.fileSig === fileSig);
      if (isDup) {
        skippedDuplicate = true;
        continue;
      }

      const localId = `photo_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      let objectUrl = null;
      try {
        objectUrl = URL.createObjectURL(file);
        objectUrlsRef.current.add(objectUrl);
      } catch {
        objectUrl = '';
      }

      newEntries.push({
        localId,
        fileSig,
        fileName: file.name || 'photo.jpg',
        fileSize: file.size || 0,
        sourceFile: file,
        objectUrl,
        previewUrl: objectUrl || '',
        compressedDataUrl: null,
        status: 'queued',
        uploadId: null,
        existingPhotoId: null,
        error: '',
        abortController: null,
        attached: false
      });
    }

    if (skippedDuplicate && errors.length === 0) {
      errors.push('Duplicate photo selection skipped.');
    }

    if (newEntries.length > 0) {
      syncPhotoItems((prev) => [...prev, ...newEntries].slice(0, 4));
      processUploadQueue();
    }

    if (errors.length > 0) {
      setFormErrors((prev) => ({ ...prev, photos: errors.join(' ') }));
    } else {
      setFormErrors((prev) => ({ ...prev, photos: '' }));
    }

    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleRetryPhoto = useCallback((localId) => {
    const target = photoItemsRef.current.find((p) => p.localId === localId);
    if (!target || target.status !== 'failed') return;
    syncPhotoItems((prev) =>
      prev.map((p) => (p.localId === localId ? { ...p, status: 'queued', error: '' } : p))
    );
    setFormErrors((prev) => ({ ...prev, photos: '' }));
    processUploadQueue();
  }, [processUploadQueue, syncPhotoItems]);

  const handleMovePhoto = (index, direction) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= photoItemsRef.current.length) return;
    syncPhotoItems((prev) => {
      if (targetIndex < 0 || targetIndex >= prev.length) return prev;
      const next = [...prev];
      const temp = next[index];
      next[index] = next[targetIndex];
      next[targetIndex] = temp;
      return next;
    });
  };

  const handleRemovePhoto = (indexToRemove) => {
    const target = photoItemsRef.current[indexToRemove];
    if (target) {
      removedLocalIdsRef.current.add(target.localId);
      if (target.abortController) {
        try {
          target.abortController.abort();
        } catch {
          // Ignore abort errors
        }
      }
      if (target.objectUrl) {
        revokeTrackedUrl(target.objectUrl);
      }
      if (target.uploadId && !target.attached) {
        listingsApi.deleteStagedPhoto(target.uploadId);
      }
    }
    syncPhotoItems((prev) => prev.filter((_, idx) => idx !== indexToRemove));
    setFormErrors((prev) => ({ ...prev, photos: '' }));
    notifyUploadWaitersIfIdle();
  };

  const handleEditListingClick = (e, item) => {
    if (e) e.stopPropagation();
    if (!canManageListing(user, item)) return;

    if (autoCloseTimerRef.current) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }

    setIsEditing(true);
    setEditingId(item.id);
    editingItemRef.current = item;
    setIsPublishedSuccess(false);
    setSubmitError('');

    const source =
      item.hasPendingEdit && item.pendingEdit
        ? {
            ...item,
            ...item.pendingEdit,
            condition: item.pendingEdit.item_condition || item.pendingEdit.condition || item.condition,
            notes: item.pendingEdit.meetup_spot || item.pendingEdit.notes || item.notes,
            hasNotes:
              item.pendingEdit.has_notes !== undefined
                ? Boolean(item.pendingEdit.has_notes)
                : Boolean(item.hasNotes ?? item.has_notes),
            origPrice:
              item.pendingEdit.original_price !== undefined
                ? item.pendingEdit.original_price
                : item.origPrice,
            photos:
              Array.isArray(item.pendingEdit.photos) && item.pendingEdit.photos.length > 0
                ? item.pendingEdit.photos
                : item.photos
          }
        : item;

    const categoryId = resolveCategoryId(source);
    const meetupValue = (source.notes || source.meetup_spot || source.meetupSpot || '').trim();
    const isKnownSpot = MEETUP_OPTIONS.includes(meetupValue);
    const photosList =
      source.photos && source.photos.length > 0
        ? source.photos
        : source.image
        ? [source.image]
        : [];

    const metaList = [
      ...(Array.isArray(source.photoMeta) ? source.photoMeta : []),
      ...(Array.isArray(item.pendingEdit?.photoMeta) ? item.pendingEdit.photoMeta : [])
    ];
    formGenerationRef.current += 1;
    cleanupUnattachedUploads(photoItemsRef.current);
    removedLocalIdsRef.current.clear();
    activeUploadCountRef.current = 0;

    const initialPhotoItems = photosList.map((url, i) => {
      const matched = metaList.find(
        (m) => m && (m.url === url || m.thumbUrl === url || m.thumbnailUrl === url)
      );
      return {
        localId: `existing_${i}_${Date.now()}`,
        fileSig: null,
        fileName: `photo_${i + 1}`,
        fileSize: 0,
        sourceFile: null,
        objectUrl: null,
        previewUrl: url,
        compressedDataUrl: null,
        status: 'existing',
        uploadId: null,
        existingPhotoId: matched?.id != null ? String(matched.id) : null,
        error: '',
        abortController: null,
        attached: true
      };
    });
    photoItemsRef.current = initialPhotoItems;
    setPhotoItems(initialPhotoItems);
    setIsWaitingForUploads(false);

    setFormData({
      title: source.title || '',
      category_id: categoryId,
      subcategory_id: source.subcategory_id || null,
      price: source.price !== undefined && source.price !== null ? String(source.price) : '',
      origPrice: source.origPrice ? String(source.origPrice) : '',
      condition: source.condition || 'Like New',
      hasNotes: Boolean(source.hasNotes ?? source.has_notes),
      meetupSpot: isKnownSpot ? meetupValue : meetupValue ? 'Other' : 'Library Entrance',
      customMeetupSpot: isKnownSpot ? '' : meetupValue,
      description: source.description || '',
      seller: item.seller ? item.seller.replace(/\s*\(You\)/i, '').trim() : (user?.name || 'Campus Student'),
      photos: photosList
    });

    setFormErrors({});
    setTouchedFields({});
    setCurrentStep(1);
    setIsSellModalOpen(true);
  };

  const handlePublishListing = async (e) => {
    if (e) e.preventDefault();
    if (isSubmittingRef.current) return;

    if (!user) {
      setSubmitError('Please sign in with your Chitkara account before submitting.');
      return;
    }

    if (formData.photos.length === 0 || photoItemsRef.current.length === 0) {
      setFormErrors((prev) => ({
        ...prev,
        photos: 'Please upload at least 1 real photo of your item.'
      }));
      return;
    }

    const submitGeneration = formGenerationRef.current;

    const ensurePhotosUploadedForSubmit = async () => {
      const hasActive = photoItemsRef.current.some(
        (p) => p.status === 'queued' || p.status === 'processing' || p.status === 'uploading'
      );
      if (hasActive) {
        setIsWaitingForUploads(true);
        await waitForActiveUploads();
        setIsWaitingForUploads(false);
      }
      if (formGenerationRef.current !== submitGeneration) {
        return null;
      }
      const failedItems = photoItemsRef.current.filter((p) => p.status === 'failed');
      if (failedItems.length > 0) {
        const msg =
          failedItems.length === 1
            ? failedItems[0].error || 'A photo failed to upload. Retry or remove it before publishing.'
            : `${failedItems.length} photos failed to upload. Retry or remove failed photos before publishing.`;
        setSubmitError(msg);
        return null;
      }
      if (photoItemsRef.current.length === 0) {
        setFormErrors((prev) => ({
          ...prev,
          photos: 'Please upload at least 1 real photo of your item.'
        }));
        return null;
      }
      return photoItemsRef.current.map((p) => {
        if (IS_CLOUD_MODE) {
          if (p.uploadId) return { uploadId: p.uploadId };
          if (p.existingPhotoId != null) return { existingPhotoId: p.existingPhotoId };
        }
        return p.previewUrl;
      });
    };

    const catObj = categories.find((c) => c.id === formData.category_id);
    const categoryName = catObj ? catObj.name : 'Books & Notes';
    const subcatObj = catObj?.subcategories?.find((s) => s.id === formData.subcategory_id);
    const validSubcategoryId = subcatObj ? subcatObj.id : null;
    const subcategoryName = subcatObj ? subcatObj.name : null;
    const categoryTheme = CATEGORY_THEME_MAP[formData.category_id] || 'theme-academic';
    const categoryIcon = catObj?.icon || 'sell';
    const finalMeetup = (formData.meetupSpot === 'Other' ? formData.customMeetupSpot : formData.meetupSpot).trim();
    const cleanedDesc = (formData.description || '').trim();
    const cleanedTitle = (formData.title || '').trim();
    const newPrice = Number(formData.price);
    const parsedOrig =
      formData.origPrice !== '' && formData.origPrice !== null && formData.origPrice !== undefined
        ? Number(formData.origPrice)
        : null;
    const effectiveOrigPrice = parsedOrig && Number.isFinite(parsedOrig) && parsedOrig > newPrice ? parsedOrig : null;

    if (isEditing && editingId) {
      const existingItem =
        productList.find((p) => String(p.id) === String(editingId)) ||
        editingItemRef.current;
      const oldPrice = Number(existingItem?.price);
      const isPriceChanged = newPrice !== oldPrice;
      const oldOrig = existingItem?.origPrice && Number(existingItem.origPrice) > oldPrice ? Number(existingItem.origPrice) : null;
      const isOrigPriceChanged = effectiveOrigPrice !== oldOrig;

      const existingCatId = existingItem?.category_id || resolveCategoryId(existingItem);
      const isTitleChanged = cleanedTitle !== (existingItem?.title || '').trim();
      const isCategoryChanged = formData.category_id !== existingCatId;
      const isSubcategoryChanged = (validSubcategoryId || null) !== (existingItem?.subcategory_id || null);
      const isConditionChanged = formData.condition !== (existingItem?.condition || '');
      const isDescChanged = cleanedDesc !== (existingItem?.description || '').trim();
      const isMeetupChanged = finalMeetup !== (existingItem?.notes || '').trim();
      const isNotesChanged = Boolean(formData.hasNotes) !== Boolean(existingItem?.hasNotes ?? existingItem?.has_notes);

      const oldPhotos = existingItem?.photos || (existingItem?.image ? [existingItem.image] : []);
      const newPhotos = formData.photos || [];
      const isPhotosChanged =
        oldPhotos.length !== newPhotos.length ||
        oldPhotos.some((p, i) => p !== newPhotos[i]);

      if (!IS_DEMO_MODE && existingItem?.status === 'pending' && isPhotosChanged) {
        setSubmitError('Photos cannot be modified while a brand-new listing is awaiting initial admin review. Keep current photos to save detail or price updates.');
        return;
      }

      const isContentChanged =
        isTitleChanged ||
        isCategoryChanged ||
        isSubcategoryChanged ||
        isConditionChanged ||
        isDescChanged ||
        isMeetupChanged ||
        isNotesChanged ||
        isPhotosChanged;

      // Saving an edit with NO changes just closes the modal cleanly
      if (!isContentChanged && !isPriceChanged && !isOrigPriceChanged) {
        closeSellModal();
        return;
      }

      isSubmittingRef.current = true;
      setIsSubmitting(true);
      setSubmitError('');

      try {
        const submissionPhotos = await ensurePhotosUploadedForSubmit();
        if (!submissionPhotos) return;

        const actionResult = await dispatch(
          updateListingAction({
            id: editingId,
            updates: {
              expectedListingVersion: existingItem?.version,
              existingListing: existingItem,
              title: cleanedTitle,
              category: categoryName,
              category_id: formData.category_id,
              subcategory: subcategoryName,
              subcategory_id: validSubcategoryId,
              price: newPrice,
              origPrice: effectiveOrigPrice,
              condition: formData.condition,
              icon: categoryIcon,
              categoryTheme: categoryTheme,
              notes: finalMeetup,
              hasNotes: Boolean(formData.hasNotes),
              image: formData.photos[0] || null,
              photos: submissionPhotos,
              description: cleanedDesc,
              seller: user?.name || (existingItem?.seller ? existingItem.seller.replace(/\s*\(You\)/i, '').trim() : 'Campus Student'),
              editedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            },
            currentUser: user
          })
        );

        if (updateListingAction.fulfilled.match(actionResult)) {
          photoItemsRef.current = photoItemsRef.current.map((p) => ({ ...p, attached: true }));
          const payload = actionResult.payload;
          const editType = payload?.editType;
          if (payload?.data) {
            editingItemRef.current = payload.data;
          }
          onMutationSuccess?.(payload?.data || null);

          if (editType === 'no_change') {
            closeSellModal();
            return;
          }

          if (editType === 'price_only') {
            setEditResultType('price_only');
            setIsPublishedSuccess(true);
            if (setAdminAlert) {
              setAdminAlert({
                type: 'success',
                text: `Price for "${existingItem?.title || cleanedTitle}" updated to ₹${newPrice.toLocaleString('en-IN')}`
              });
            }
            onNotify?.({
              eventKey: `price_${editingId}_${newPrice}_${Date.now()}`,
              title: 'Listing Price Updated',
              desc: `"${existingItem?.title || cleanedTitle}" is now listed at ₹${newPrice.toLocaleString('en-IN')}.`,
              icon: 'sell',
              listingId: String(editingId),
              linkTo: `/listing/${editingId}`
            });
            autoCloseTimerRef.current = setTimeout(() => {
              closeSellModal();
              if (setAdminAlert) setAdminAlert(null);
            }, 1800);
            return;
          }

          if (editType === 'resubmission') {
            setEditResultType('pending_approval');
            setIsPublishedSuccess(true);
            if (setAdminAlert) {
              setAdminAlert({
                type: 'warning',
                text: `Listing "${cleanedTitle}" resubmitted to Admin for approval ⏳`
              });
            }
            onNotify?.({
              eventKey: `resubmit_${editingId}_${Date.now()}`,
              title: 'Listing Resubmitted',
              desc: `"${cleanedTitle}" was resubmitted for campus admin review.`,
              icon: 'schedule',
              listingId: String(editingId),
              linkTo: `/listing/${editingId}`
            });
            autoCloseTimerRef.current = setTimeout(() => {
              closeSellModal();
              if (setAdminAlert) setAdminAlert(null);
            }, 2500);
            return;
          }

          const alertText =
            existingItem?.status === 'approved'
              ? `Listing edits for "${cleanedTitle}" submitted to Admin for approval ⏳`
              : `Listing updates for "${cleanedTitle}" saved ⏳`;

          setEditResultType('pending_approval');
          setIsPublishedSuccess(true);
          if (setAdminAlert) {
            setAdminAlert({
              type: 'warning',
              text: alertText
            });
          }
          onNotify?.({
            eventKey: `edit_${editingId}_${Date.now()}`,
            title: 'Listing Updates Submitted',
            desc: alertText.replace(/\s*⏳$/, ''),
            icon: 'edit_note',
            listingId: String(editingId),
            linkTo: `/listing/${editingId}`
          });
          autoCloseTimerRef.current = setTimeout(() => {
            closeSellModal();
            if (setAdminAlert) setAdminAlert(null);
          }, 2500);
        } else {
          const partial = actionResult.payload?.partialUpdate;
          const errMsg = getActionErrorMessage(
            actionResult.payload,
            actionResult.error?.message || 'Unable to save listing changes. Please try again.'
          );
          if (partial?.priceUpdated && partial.updatedListing) {
            editingItemRef.current = partial.updatedListing;
            onMutationSuccess?.(partial.updatedListing);
            const livePriceText = `₹${Number(partial.updatedListing.price).toLocaleString('en-IN')}`;
            const partialMsg = `Live price updated to ${livePriceText}, but content edits could not be submitted: ${partial.proposalMessage || errMsg} Fix the details and resubmit.`;
            setSubmitError(partialMsg);
            if (setAdminAlert) {
              setAdminAlert({ type: 'warning', text: partialMsg });
            }
          } else {
            setSubmitError(errMsg);
            if (setAdminAlert) {
              setAdminAlert({ type: 'danger', text: errMsg });
            }
          }
        }
      } finally {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
      }
      return;
    }

    // New Listing
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError('');
    if (!draftClientRequestIdRef.current) {
      draftClientRequestIdRef.current =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }

    try {
      const submissionPhotos = await ensurePhotosUploadedForSubmit();
      if (!submissionPhotos) return;

      const newListing = {
        seller_id: user.id,
        title: cleanedTitle,
        category: categoryName,
        category_id: formData.category_id,
        subcategory: subcategoryName,
        subcategory_id: validSubcategoryId,
        price: newPrice,
        origPrice: effectiveOrigPrice,
        condition: formData.condition,
        seller: user?.name || 'Campus Student',
        icon: categoryIcon,
        categoryTheme: categoryTheme,
        badge: 'Waiting for Approval',
        notes: finalMeetup,
        hasNotes: Boolean(formData.hasNotes),
        image: formData.photos[0] || null,
        photos: submissionPhotos,
        description: cleanedDesc,
        status: 'pending',
        pendingType: 'new',
        clientRequestId: draftClientRequestIdRef.current,
        submittedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      };

      const actionResult = await dispatch(createListing({ data: newListing, currentUser: user }));
      if (createListing.fulfilled.match(actionResult)) {
        photoItemsRef.current = photoItemsRef.current.map((p) => ({ ...p, attached: true }));
        const createdItem = actionResult.payload;
        draftClientRequestIdRef.current = null;
        onMutationSuccess?.(createdItem || null);
        onNotify?.({
          eventKey: `create_${createdItem?.id || Date.now()}`,
          title: 'Listing Submitted for Review',
          desc: `"${newListing.title}" is pending campus admin approval.`,
          icon: 'schedule',
          listingId: createdItem?.id ? String(createdItem.id) : null,
          linkTo: createdItem?.id ? `/listing/${createdItem.id}` : null
        });
        setEditResultType('pending_approval');
        setIsPublishedSuccess(true);
        autoCloseTimerRef.current = setTimeout(() => {
          closeSellModal();
        }, 2400);
      } else {
        const errMsg = getActionErrorMessage(actionResult.payload, actionResult.error?.message || 'Unable to submit listing. Please try again.');
        setSubmitError(errMsg);
        if (setAdminAlert) {
          setAdminAlert({ type: 'danger', text: errMsg });
        }
      }
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return {
    isSellModalOpen: Boolean(user && isSellModalOpen),
    openSellModal,
    closeSellModal,
    currentStep,
    setCurrentStep,
    isEditing,
    isPublishedSuccess,
    setIsPublishedSuccess,
    editResultType,
    isSubmitting,
    isWaitingForUploads,
    submitError,
    photoItems,
    isDragging,
    setIsDragging,
    isConditionOpen,
    setIsConditionOpen,
    fileInputRef,
    conditionDropdownRef,
    formData,
    setFormData,
    formErrors,
    resetForm,
    handleFieldChange,
    handleBlur,
    handleCategoryChange,
    handleSelectCondition,
    handleMeetupChange,
    handleNextStep,
    handlePhotoFiles,
    handleRetryPhoto,
    handleMovePhoto,
    handleRemovePhoto,
    handleEditListingClick,
    handlePublishListing
  };
}
