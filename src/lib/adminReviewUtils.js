import { categories } from './categories.js';
import { formatListingPrice } from './constants.js';
import { IS_DEMO_MODE, IS_PUBLIC_SHOWCASE } from './demoMode.js';
import { SEEDED_USERS } from './mockUsers.js';

export function resolveListingSellerMeta(item) {
  if (!item) {
    return {
      name: 'Campus Student',
      department: 'Chitkara University',
      studentId: 'N/A',
      email: ''
    };
  }

  const sellerUser = IS_DEMO_MODE
    ? SEEDED_USERS.find(
        (u) =>
          u.id === item.seller_id ||
          u.email === item.seller_email ||
          u.name === item.seller_name ||
          u.name === item.seller
      )
    : null;

  const name = item.seller_name || sellerUser?.name || item.seller || 'Campus Student';
  const department =
    item.seller_department ||
    sellerUser?.department ||
    (IS_DEMO_MODE && item.seller_id === 'student_a' ? 'Computer Science & Engineering' : 'Chitkara University');
  const studentId =
    item.seller_student_id ||
    sellerUser?.studentId ||
    sellerUser?.student_id ||
    (IS_DEMO_MODE && item.seller_id === 'student_a' ? (IS_PUBLIC_SHOWCASE ? '00000001' : '2110990696') : item.seller_id || 'N/A');
  const email =
    item.seller_email ||
    sellerUser?.email ||
    (IS_DEMO_MODE && item.seller_id === 'student_a' ? (IS_PUBLIC_SHOWCASE ? 'student.a.demo@chitkara.edu.in' : 'satkar0696.becse25@chitkara.edu.in') : '');

  return { name, department, studentId, email };
}

export function formatAdminTimestamp(isoString, fallback = 'Recently') {
  if (!isoString) return fallback;
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return parsed.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short'
  });
}

export function getListingPhotos(item) {
  if (!item) return [];
  if (Array.isArray(item.photos) && item.photos.length > 0) return item.photos;
  return item.image ? [item.image] : [];
}

export function isBooksCategory(catId, catName) {
  return catId === 'books-notes' || Boolean(catName && catName.toLowerCase().includes('book'));
}

/**
 * Computes structured field and photo differences between live listing data
 * and any proposed student edits in item.pendingEdit.
 */
export function computeListingDiff(item) {
  if (!item || !item.pendingEdit) {
    return null;
  }

  const prop = item.pendingEdit;

  const currCatObj = categories.find((c) => c.id === item.category_id);
  const currSubcatObj = currCatObj?.subcategories?.find(
    (s) => s.id === item.subcategory_id || s.name === item.subcategory
  );
  const currCatName = currCatObj ? currCatObj.name : item.category;
  const currSubcatName = currSubcatObj ? currSubcatObj.name : item.subcategory || null;
  const currCategoryStr = `${currCatName}${currSubcatName ? ` • ${currSubcatName}` : ''}`;

  const propCatId = prop.category_id || item.category_id;
  const propCatObj = categories.find((c) => c.id === propCatId) || currCatObj;
  const propSubcatId = prop.subcategory_id !== undefined ? prop.subcategory_id : item.subcategory_id;
  const propSubcatObj = propCatObj?.subcategories?.find((s) => s.id === propSubcatId);
  const propCatName = propCatObj ? propCatObj.name : currCatName;
  const propSubcatName = propSubcatId ? propSubcatObj?.name || 'General' : null;
  const propCategoryStr = `${propCatName}${propSubcatName ? ` • ${propSubcatName}` : ''}`;

  const currentPhotos = getListingPhotos(item);
  const proposedPhotos =
    Array.isArray(prop.photos) && prop.photos.length > 0 ? prop.photos : currentPhotos;

  const isPhotosChanged =
    currentPhotos.length !== proposedPhotos.length ||
    currentPhotos.some((url, idx) => url !== proposedPhotos[idx]);

  const currOrigVal =
    item.origPrice && Number(item.origPrice) > Number(item.price) ? Number(item.origPrice) : null;
  const propPriceVal = prop.price !== undefined ? Number(prop.price) : Number(item.price);
  const propOrigRaw = prop.original_price !== undefined ? Number(prop.original_price) : currOrigVal;
  const propOrigVal =
    propOrigRaw && Number.isFinite(propOrigRaw) && propOrigRaw > propPriceVal ? propOrigRaw : null;

  const currTitle = (item.title || '').trim();
  const propTitle = prop.title !== undefined ? prop.title.trim() : currTitle;
  const currCond = (item.condition || 'Good').trim();
  const propCond = (prop.item_condition || prop.condition || currCond).trim();
  const currMeetup = (item.notes || 'Library Entrance').trim();
  const propMeetup = (prop.meetup_spot || prop.notes || currMeetup).trim();
  const currDesc = (item.description || '').trim();
  const propDesc = prop.description !== undefined ? prop.description.trim() : currDesc;
  const currNotesFlag = Boolean(item.hasNotes ?? item.has_notes);
  const propNotesFlag = prop.has_notes !== undefined ? Boolean(prop.has_notes) : currNotesFlag;

  const includeStudyNotes =
    propCatId === 'books-notes' || item.category_id === 'books-notes' || currNotesFlag !== propNotesFlag;

  const diffFields = [
    {
      key: 'title',
      label: 'Title',
      current: currTitle || '(empty)',
      proposed: propTitle || '(empty)',
      isChanged: propTitle !== currTitle
    },
    {
      key: 'category',
      label: 'Category',
      current: currCategoryStr,
      proposed: propCategoryStr,
      isChanged: currCategoryStr !== propCategoryStr
    },
    {
      key: 'price',
      label: 'Selling Price',
      current: formatListingPrice(item.price),
      proposed: formatListingPrice(propPriceVal),
      isChanged: Number(item.price) !== propPriceVal
    },
    {
      key: 'origPrice',
      label: 'Original Price',
      current: currOrigVal ? `₹${currOrigVal.toLocaleString('en-IN')}` : 'None',
      proposed: propOrigVal ? `₹${propOrigVal.toLocaleString('en-IN')}` : 'None',
      isChanged: (currOrigVal || '') !== (propOrigVal || '')
    },
    {
      key: 'condition',
      label: 'Condition',
      current: currCond,
      proposed: propCond,
      isChanged: propCond !== currCond
    },
    {
      key: 'meetup',
      label: 'Meetup Spot',
      current: currMeetup,
      proposed: propMeetup,
      isChanged: propMeetup !== currMeetup
    },
    ...(includeStudyNotes
      ? [
          {
            key: 'hasNotes',
            label: 'Study Notes',
            current: currNotesFlag ? 'Includes notes' : 'No notes',
            proposed: propNotesFlag ? 'Includes notes' : 'No notes',
            isChanged: propNotesFlag !== currNotesFlag
          }
        ]
      : []),
    {
      key: 'description',
      label: 'Description',
      current: currDesc || '(empty)',
      proposed: propDesc || '(empty)',
      isChanged: propDesc !== currDesc
    }
  ];

  const changedCount = diffFields.filter((f) => f.isChanged).length + (isPhotosChanged ? 1 : 0);

  return {
    diffFields,
    currentPhotos,
    proposedPhotos,
    isPhotosChanged,
    changedCount,
    currCategoryStr,
    propCategoryStr,
    propPriceVal,
    propOrigVal,
    proposedItemSnapshot: {
      ...item,
      title: prop.title !== undefined ? prop.title : item.title,
      price: propPriceVal,
      origPrice: propOrigVal,
      category: propCatName,
      category_id: propCatId,
      subcategory: propSubcatName || 'General',
      subcategory_id: propSubcatId,
      condition: propCond,
      notes: propMeetup,
      description: prop.description !== undefined ? prop.description : item.description,
      hasNotes: propNotesFlag,
      has_notes: propNotesFlag,
      photos: proposedPhotos,
      image: proposedPhotos[0] || item.image,
      badge: item.badge || 'Verified',
      status: 'approved'
    }
  };
}
