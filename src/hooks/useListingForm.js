import { useState, useRef, useEffect, useCallback } from 'react';
import { categories } from '../lib/categories.js';
import { CATEGORY_THEME_MAP, MEETUP_OPTIONS, resolveCategoryId } from '../lib/constants.js';
import { canManageListing } from '../lib/permissions.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import {
  createListing,
  updateListing as updateListingAction,
  getActionErrorMessage
} from '../store/slices/listingsSlice.js';
import imgCalcBook from '../assets/products/calculus.jpg';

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
  const [submitError, setSubmitError] = useState('');

  const fileInputRef = useRef(null);
  const conditionDropdownRef = useRef(null);
  const isSubmittingRef = useRef(false);
  const draftClientRequestIdRef = useRef(null);
  const autoCloseTimerRef = useRef(null);
  const editingItemRef = useRef(null);

  const [formData, setFormData] = useState({
    ...INITIAL_FORM_DATA,
    seller: user?.name || 'Campus Student'
  });
  const [formErrors, setFormErrors] = useState({});
  const [, setTouchedFields] = useState({});

  const resetForm = useCallback(() => {
    if (autoCloseTimerRef.current) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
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
  }, [user]);

  const [prevUserId, setPrevUserId] = useState(() => user?.id || null);
  const currentUserId = user?.id || null;

  // Immediately clear modal state if user signs out or switches accounts
  if (currentUserId !== prevUserId) {
    setPrevUserId(currentUserId);
    if (isSellModalOpen) {
      setIsSellModalOpen(false);
    }
    if (isSubmitting) {
      setIsSubmitting(false);
    }
  }

  // Full reset whenever modal closes (blocked cleanly while async submission is in progress)
  const closeSellModal = useCallback(() => {
    if (isSubmittingRef.current) return;
    setIsSellModalOpen(false);
    resetForm();
  }, [resetForm]);

  useEffect(() => {
    return () => {
      if (autoCloseTimerRef.current) {
        clearTimeout(autoCloseTimerRef.current);
      }
    };
  }, []);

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

  const handlePhotoFiles = async (files) => {
    if (!files || files.length === 0) return;
    const currentCount = formData.photos.length;
    const remainingSlots = 4 - currentCount;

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
    const { compressImage } = await import('../lib/imageCompressor.js');
    const compressionPromises = filesToLoad.map((file) => compressImage(file));
    const results = await Promise.allSettled(compressionPromises);

    const newPhotos = [];
    const errors = [];
    let skippedDuplicate = false;

    if (truncatedCount > 0) {
      errors.push(
        `Only ${filesToLoad.length} of ${totalSelected} selected photos were added (maximum 4 photos per listing).`
      );
    }

    results.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        const photoUrl = res.value;
        if (formData.photos.includes(photoUrl) || newPhotos.includes(photoUrl)) {
          skippedDuplicate = true;
        } else {
          newPhotos.push(photoUrl);
        }
      } else {
        const errorMsg = res.reason?.message || `Failed to process "${filesToLoad[idx].name}".`;
        errors.push(errorMsg);
      }
    });

    if (skippedDuplicate && errors.length === 0) {
      errors.push('Duplicate photo selection skipped.');
    }

    if (newPhotos.length > 0) {
      setFormData((prev) => ({
        ...prev,
        photos: [...prev.photos, ...newPhotos.filter((p) => !prev.photos.includes(p))].slice(0, 4)
      }));
    }

    if (errors.length > 0) {
      setFormErrors((prev) => ({ ...prev, photos: errors.join(' ') }));
    } else {
      setFormErrors((prev) => ({ ...prev, photos: '' }));
    }

    // Reset file input so re-adding a removed photo triggers onChange
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleAddSamplePhoto = (sampleImg) => {
    if (formData.photos.length >= 4) {
      setFormErrors((prev) => ({ ...prev, photos: 'Maximum 4 photos allowed.' }));
      return;
    }
    if (formData.photos.includes(sampleImg)) {
      setFormErrors((prev) => ({ ...prev, photos: 'That sample photo is already added.' }));
      return;
    }
    setFormData((prev) => ({
      ...prev,
      photos: [...prev.photos, sampleImg]
    }));
    setFormErrors((prev) => ({ ...prev, photos: '' }));
  };

  const handleMovePhoto = (index, direction) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= formData.photos.length) return;
    const newPhotos = [...formData.photos];
    const temp = newPhotos[index];
    newPhotos[index] = newPhotos[targetIndex];
    newPhotos[targetIndex] = temp;
    setFormData((prev) => ({ ...prev, photos: newPhotos }));
  };

  const handleRemovePhoto = (indexToRemove) => {
    setFormData((prev) => ({
      ...prev,
      photos: prev.photos.filter((_, idx) => idx !== indexToRemove)
    }));
    setFormErrors((prev) => ({ ...prev, photos: '' }));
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

    if (formData.photos.length === 0) {
      setFormErrors((prev) => ({
        ...prev,
        photos: 'Please upload at least 1 photo of your item (or select a campus sample photo below).'
      }));
      return;
    }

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
              image: formData.photos[0] || imgCalcBook,
              photos: formData.photos,
              description: cleanedDesc,
              seller: user?.name || (existingItem?.seller ? existingItem.seller.replace(/\s*\(You\)/i, '').trim() : 'Campus Student'),
              editedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            },
            currentUser: user
          })
        );

        if (updateListingAction.fulfilled.match(actionResult)) {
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
      image: formData.photos[0] || imgCalcBook,
      photos: formData.photos,
      description: cleanedDesc,
      status: 'pending',
      pendingType: 'new',
      clientRequestId: draftClientRequestIdRef.current,
      submittedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    try {
      const actionResult = await dispatch(createListing({ data: newListing, currentUser: user }));
      if (createListing.fulfilled.match(actionResult)) {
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
    submitError,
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
    handleAddSamplePhoto,
    handleMovePhoto,
    handleRemovePhoto,
    handleEditListingClick,
    handlePublishListing
  };
}
