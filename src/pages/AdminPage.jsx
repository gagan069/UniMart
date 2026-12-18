import React, { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore, lazy, Suspense } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useSelector, useDispatch } from 'react-redux';
import { useAuth } from '../context/authContextState.js';
import { useTheme } from '../context/themeContextState.js';
import {
  fetchListings,
  approveListing as approveListingAction,
  rejectListing as rejectListingAction,
  deleteListing as deleteListingAction,
  setListingsSnapshot,
  getActionErrorMessage,
  isConflictPayload
} from '../store/slices/listingsSlice.js';
import {
  selectAllListings,
  selectListingsStatus,
  selectListingsError
} from '../store/selectors.js';
import { listingsApi } from '../api/listingsApi.js';
import { isAbortError } from '../api/httpClient.js';
import { useToast } from '../hooks/useToast.js';
import ToastAlert from '../components/ToastAlert.jsx';
import ListingImage from '../components/ListingImage.jsx';
import AdminSidebar from '../components/admin/AdminSidebar.jsx';
import AdminSummaryStrip from '../components/admin/AdminSummaryStrip.jsx';
import AdminListingInspector from '../components/admin/AdminListingInspector.jsx';
import AdminConfirmModal from '../components/admin/AdminConfirmModal.jsx';
import AdminEditDiffViewer from '../components/admin/AdminEditDiffViewer.jsx';
import AdminReportsPanel from '../components/admin/AdminReportsPanel.jsx';
import AdminFeedbackPanel from '../components/admin/AdminFeedbackPanel.jsx';
import Pagination from '../components/Pagination.jsx';
import { categories } from '../lib/categories.js';
import { CATEGORY_THEME_MAP, resolveCategoryId, formatListingPrice } from '../lib/constants.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { formatAdminTimestamp } from '../lib/adminReviewUtils.js';
import { useBlockingLoadingEffect } from '../lib/loadingTracker.js';
import { isListingOwner } from '../lib/permissions.js';
import { resetDatabase } from '../api/db.js';
import { appendNotificationForUserId } from '../lib/accountStorage.js';
import '../Dashboard.css';
import './AdminPage.css';

const AdminPreviewModal = lazy(() => import('../components/admin/AdminPreviewModal.jsx'));

const ADMIN_PAGE_SIZE = 25;

function useMediaQuery(query) {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (typeof window === 'undefined') return () => {};
      const mql = window.matchMedia(query);
      mql.addEventListener('change', onStoreChange);
      return () => mql.removeEventListener('change', onStoreChange);
    },
    () => (typeof window !== 'undefined' ? window.matchMedia(query).matches : true),
    () => true
  );
}

function StatusTag({ item }) {
  if (item.status === 'pending') {
    return (
      <span className="adm-status-chip badge-pending">
        <span className="material-symbols-outlined" style={{ fontSize: '13px' }} aria-hidden="true">schedule</span>
        <span>Pending review</span>
      </span>
    );
  }
  if (item.hasPendingEdit) {
    return (
      <span className="adm-status-chip badge-pending">
        <span className="material-symbols-outlined" style={{ fontSize: '13px' }} aria-hidden="true">edit_note</span>
        <span>Edit pending</span>
      </span>
    );
  }
  if (item.status === 'rejected') {
    return (
      <span className="adm-status-chip badge-rejected">
        <span className="material-symbols-outlined" style={{ fontSize: '13px' }} aria-hidden="true">cancel</span>
        <span>Rejected</span>
      </span>
    );
  }
  if (item.status === 'sold') {
    return (
      <span className="adm-status-chip badge-sold">
        <span className="material-symbols-outlined" style={{ fontSize: '13px' }} aria-hidden="true">sell</span>
        <span>Sold</span>
      </span>
    );
  }
  return (
    <span className="adm-status-chip badge-approved">
      <span className="material-symbols-outlined" style={{ fontSize: '13px' }} aria-hidden="true">check_circle</span>
      <span>Approved</span>
    </span>
  );
}

export default function AdminPage() {
  const { user, logout, canDualMode = false, setWorkspaceMode } = useAuth();
  const dispatch = useDispatch();
  const productList = useSelector(selectAllListings);
  const reduxListingsStatus = useSelector(selectListingsStatus);
  const reduxListingsError = useSelector(selectListingsError);
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();

  const isWideDesktop = useMediaQuery('(min-width: 1200px)');
  const isTableLayout = useMediaQuery('(min-width: 992px)');

  const { toast, showToast, hideToast } = useToast(4200);

  const [activeView, setActiveView] = useState(() => {
    const p = new URLSearchParams(location.search || '').get('view');
    return ['overview', 'pending', 'catalog', 'reports', 'feedback'].includes(p) ? p : 'overview';
  }); // 'overview' | 'pending' | 'catalog' | 'reports' | 'feedback'
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState(() => {
    const p = new URLSearchParams(location.search || '').get('view');
    return p === 'pending' ? 'Pending' : 'All';
  }); // 'All' | 'Approved' | 'Pending' | 'Rejected' | 'Sold'
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [expandedDiffId, setExpandedDiffId] = useState(null);
  const [selectedId, setSelectedId] = useState(() => {
    const lid = new URLSearchParams(location.search || '').get('listingId');
    return lid ? String(lid) : null;
  });
  const [prevLocationSearch, setPrevLocationSearch] = useState(location.search);

  if (location.search !== prevLocationSearch) {
    setPrevLocationSearch(location.search);
    const params = new URLSearchParams(location.search || '');
    const viewParam = params.get('view');
    const listingParam = params.get('listingId');
    if (viewParam === 'pending') {
      setActiveView('pending');
      setStatusFilter('Pending');
    } else if (viewParam === 'catalog') {
      setActiveView('catalog');
      setStatusFilter('All');
    } else if (viewParam === 'reports' || viewParam === 'feedback') {
      setActiveView(viewParam);
    } else if (viewParam === 'overview') {
      setActiveView('overview');
    }
    if (listingParam) {
      setSelectedId(String(listingParam));
    }
  }
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isModerating, setIsModerating] = useState(false);
  const isModeratingRef = useRef(false);
  const lastTriggerRef = useRef(null);

  const [adminPage, setAdminPage] = useState(1);
  const [adminRefreshNonce, setAdminRefreshNonce] = useState(0);
  const [isAdminRefreshing, setIsAdminRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(null);
  const refreshSeqRef = useRef(0);
  const lastAutoRefreshAtRef = useRef(0);
  const triggerAdminRefresh = useCallback(() => {
    lastAutoRefreshAtRef.current = Date.now();
    setAdminRefreshNonce((n) => n + 1);
  }, []);

  const [backendSummary, setBackendSummary] = useState(null);
  const [backendPendingState, setBackendPendingState] = useState({
    items: [],
    pagination: { page: 1, pageSize: 50, total: 0, totalPages: 1 },
    status: 'idle',
    error: null
  });
  const [backendCatalogState, setBackendCatalogState] = useState({
    items: [],
    pagination: { page: 1, pageSize: ADMIN_PAGE_SIZE, total: 0, totalPages: 1 },
    status: 'idle',
    error: null
  });

  useEffect(() => {
    if (IS_DEMO_MODE) return undefined;
    const trimmed = searchQuery.trim();
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, trimmed === '' ? 0 : 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const [prevAdminFilterKey, setPrevAdminFilterKey] = useState(
    () => `${activeView}__${statusFilter}__${categoryFilter}__${searchQuery}`
  );
  const currentAdminFilterKey = `${activeView}__${statusFilter}__${categoryFilter}__${searchQuery}`;
  if (currentAdminFilterKey !== prevAdminFilterKey) {
    setPrevAdminFilterKey(currentAdminFilterKey);
    setAdminPage(1);
  }

  const [previewModalItem, setPreviewModalItem] = useState(null);

  const [confirmModal, setConfirmModal] = useState({
    isOpen: false,
    type: null,
    item: null
  });

  useEffect(() => {
    const requestSeq = ++refreshSeqRef.current;

    if (IS_DEMO_MODE) {
      let active = true;
      let demoSettled = false;
      Promise.resolve().then(() => {
        if (active && !demoSettled && refreshSeqRef.current === requestSeq) {
          setIsAdminRefreshing(true);
        }
      });
      Promise.resolve(dispatch(fetchListings({ currentUser: user })))
        .then((res) => {
          demoSettled = true;
          if (!active || refreshSeqRef.current !== requestSeq) return;
          if (!res?.error) {
            setLastUpdatedAt(new Date());
          }
        })
        .finally(() => {
          demoSettled = true;
          if (active && refreshSeqRef.current === requestSeq) {
            setIsAdminRefreshing(false);
          }
        });
      return () => {
        active = false;
      };
    }

    const controller = new AbortController();
    const mapAdminStatus = (sf) => {
      switch (sf) {
        case 'Approved':
          return 'approved';
        case 'Pending':
          return 'pending_queue';
        case 'Rejected':
          return 'rejected';
        case 'Sold':
          return 'sold';
        default:
          return 'all';
      }
    };

    let settled = false;
    Promise.resolve().then(() => {
      if (!settled && !controller.signal.aborted && refreshSeqRef.current === requestSeq) {
        setIsAdminRefreshing(true);
        setBackendPendingState((prev) => ({ ...prev, status: 'loading', error: null }));
        setBackendCatalogState((prev) => ({ ...prev, status: 'loading', error: null }));
      }
    });

    const summaryPromise = listingsApi.getAdminSummary({ signal: controller.signal });
    const pendingPromise = listingsApi.getAdminListings(
      {
        status: 'pending_queue',
        category: categoryFilter,
        q: debouncedSearch,
        page: 1,
        pageSize: 50
      },
      { signal: controller.signal }
    );
    const catalogPromise = listingsApi.getAdminListings(
      {
        status: mapAdminStatus(statusFilter),
        category: categoryFilter,
        q: debouncedSearch,
        page: adminPage,
        pageSize: ADMIN_PAGE_SIZE
      },
      { signal: controller.signal }
    );

    Promise.all([summaryPromise, pendingPromise, catalogPromise])
      .then(([sumRes, pendRes, catRes]) => {
        settled = true;
        if (controller.signal.aborted || refreshSeqRef.current !== requestSeq) return;
        setBackendSummary(sumRes.summary || null);
        setBackendPendingState({
          items: pendRes.items,
          pagination: pendRes.pagination,
          status: 'succeeded',
          error: null
        });
        setBackendCatalogState({
          items: catRes.items,
          pagination: catRes.pagination,
          status: 'succeeded',
          error: null
        });

        const merged = new Map();
        catRes.items.forEach((item) => item?.id != null && merged.set(String(item.id), item));
        pendRes.items.forEach((item) => item?.id != null && merged.set(String(item.id), item));
        dispatch(setListingsSnapshot([...merged.values()]));
        setLastUpdatedAt(new Date());
      })
      .catch((err) => {
        settled = true;
        if (isAbortError(err) || controller.signal.aborted || refreshSeqRef.current !== requestSeq) return;
        const msg = err.message || 'Unable to load moderation catalog.';
        setBackendPendingState((prev) => ({ ...prev, status: 'failed', error: msg }));
        setBackendCatalogState((prev) => ({ ...prev, status: 'failed', error: msg }));
      })
      .finally(() => {
        if (!controller.signal.aborted && refreshSeqRef.current === requestSeq) {
          setIsAdminRefreshing(false);
        }
      });

    return () => controller.abort();
  }, [dispatch, user, statusFilter, categoryFilter, debouncedSearch, adminPage, adminRefreshNonce]);

  useEffect(() => {
    if (IS_DEMO_MODE) {
      if (typeof window === 'undefined') return undefined;
      const handleStorage = (event) => {
        if (event.key && event.key.startsWith('unimart_db_v6_')) {
          triggerAdminRefresh();
        }
      };
      window.addEventListener('storage', handleStorage);
      return () => window.removeEventListener('storage', handleStorage);
    }

    const handleVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
      if (confirmModal.isOpen || previewModalItem || isModeratingRef.current) return;
      if (Date.now() - lastAutoRefreshAtRef.current < 60_000) return;
      triggerAdminRefresh();
    };
    const handleAdminSignal = () => {
      if (isModeratingRef.current) return;
      triggerAdminRefresh();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('unimart:admin-summary-signal', handleAdminSignal);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('unimart:admin-summary-signal', handleAdminSignal);
      }
    };
  }, [confirmModal.isOpen, previewModalItem, triggerAdminRefresh]);

  const isLeavingAdminRef = useRef(false);

  const handleReturnToMarketplace = useCallback(() => {
    isLeavingAdminRef.current = true;
    if (canDualMode && setWorkspaceMode) {
      setWorkspaceMode('student');
    }
    navigate('/');
  }, [canDualMode, setWorkspaceMode, navigate]);

  useEffect(() => {
    if (canDualMode && !isLeavingAdminRef.current && setWorkspaceMode) {
      setWorkspaceMode('admin');
    }
  }, [canDualMode, setWorkspaceMode]);

  useEffect(() => {
    if (!selectedId || confirmModal.isOpen || previewModalItem || isMobileNavOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setSelectedId(null);
        if (lastTriggerRef.current && typeof lastTriggerRef.current.focus === 'function') {
          setTimeout(() => lastTriggerRef.current?.focus(), 0);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, confirmModal.isOpen, previewModalItem, isMobileNavOpen]);

  const listingsStatus = IS_DEMO_MODE ? reduxListingsStatus : backendCatalogState.status;
  const listingsError = IS_DEMO_MODE ? reduxListingsError : backendCatalogState.error;
  useBlockingLoadingEffect(listingsStatus === 'loading' && productList.length === 0, 'admin');

  // Derived moderation & catalog metrics from authoritative Redux list (Demo) or /api/admin/summary (Backend)
  const demoMetrics = useMemo(() => {
    const pending = [];
    let newCnt = 0;
    let editCnt = 0;
    let approved = 0;
    let rejected = 0;
    let sold = 0;
    let valueSum = 0;

    for (const item of productList) {
      if (item.status === 'pending' || item.hasPendingEdit) {
        pending.push(item);
        if (item.hasPendingEdit) editCnt += 1;
        else newCnt += 1;
      }
      if (item.status === 'approved') {
        approved += 1;
        valueSum += Number(item.price) || 0;
      } else if (item.status === 'rejected') {
        rejected += 1;
      } else if (item.status === 'sold') {
        sold += 1;
      }
    }

    return {
      pendingQueue: pending,
      pendingNewCount: newCnt,
      pendingEditCount: editCnt,
      approvedCount: approved,
      rejectedCount: rejected,
      soldCount: sold,
      totalMarketValue: valueSum
    };
  }, [productList]);

  const pendingQueue = IS_DEMO_MODE ? demoMetrics.pendingQueue : backendPendingState.items;
  const pendingNewCount = IS_DEMO_MODE ? demoMetrics.pendingNewCount : Number(backendSummary?.pendingListings || 0);
  const pendingEditCount = IS_DEMO_MODE ? demoMetrics.pendingEditCount : Number(backendSummary?.pendingEditsCount || 0);
  const approvedCount = IS_DEMO_MODE ? demoMetrics.approvedCount : Number(backendSummary?.approvedListings || 0);
  const rejectedCount = IS_DEMO_MODE ? demoMetrics.rejectedCount : Number(backendSummary?.rejectedListings || 0);
  const soldCount = IS_DEMO_MODE ? demoMetrics.soldCount : Number(backendSummary?.soldListings || 0);
  const totalMarketValue = IS_DEMO_MODE ? demoMetrics.totalMarketValue : Number(backendSummary?.approvedListingsValue || 0);

  const totalCount = IS_DEMO_MODE ? productList.length : Number(backendSummary?.totalListings || 0);
  const pendingCount = IS_DEMO_MODE ? pendingQueue.length : Number(backendSummary?.needsReviewCount || 0);
  const openReportsCount = IS_DEMO_MODE ? 0 : Number(backendSummary?.totalOpenReportsCount || 0);
  const unreviewedFeedbackCount = IS_DEMO_MODE ? 0 : Number(backendSummary?.unreviewedFeedbackCount || 0);

  const matchesSearchAndCategory = useCallback(
    (item) => {
      if (categoryFilter !== 'All') {
        const itemCatId = resolveCategoryId(item);
        if (itemCatId !== categoryFilter) return false;
      }

      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      return (
        (item.title && item.title.toLowerCase().includes(q)) ||
        (item.seller && item.seller.toLowerCase().includes(q)) ||
        (item.category && item.category.toLowerCase().includes(q)) ||
        (item.condition && item.condition.toLowerCase().includes(q)) ||
        (item.description && item.description.toLowerCase().includes(q)) ||
        (item.notes && item.notes.toLowerCase().includes(q)) ||
        String(item.id).includes(q)
      );
    },
    [categoryFilter, searchQuery]
  );

  const visiblePendingQueue = useMemo(() => {
    if (!IS_DEMO_MODE) return backendPendingState.items;
    return pendingQueue.filter(matchesSearchAndCategory);
  }, [backendPendingState.items, pendingQueue, matchesSearchAndCategory]);

  const filteredListings = useMemo(() => {
    if (!IS_DEMO_MODE) return backendCatalogState.items;
    return productList.filter((item) => {
      if (statusFilter === 'Approved' && item.status !== 'approved') return false;
      if (statusFilter === 'Pending' && !(item.status === 'pending' || item.hasPendingEdit)) return false;
      if (statusFilter === 'Rejected' && item.status !== 'rejected') return false;
      if (statusFilter === 'Sold' && item.status !== 'sold') return false;
      return matchesSearchAndCategory(item);
    });
  }, [backendCatalogState.items, productList, statusFilter, matchesSearchAndCategory]);

  // Ensure selected listing stays consistent with current view & filters (prevents stale selections)
  const selectedItem = useMemo(() => {
    if (!selectedId) return null;
    const target = productList.find((i) => String(i.id) === String(selectedId));
    if (!target) return null;
    if (activeView === 'pending') {
      return visiblePendingQueue.some((i) => String(i.id) === String(selectedId)) ? target : null;
    }
    const inCatalog = filteredListings.some((i) => String(i.id) === String(selectedId));
    const inPendingOverview =
      activeView === 'overview' && visiblePendingQueue.some((i) => String(i.id) === String(selectedId));
    return inCatalog || inPendingOverview ? target : null;
  }, [selectedId, productList, activeView, visiblePendingQueue, filteredListings]);

  const getStatusCount = (statusKey) => {
    switch (statusKey) {
      case 'Approved':
        return approvedCount;
      case 'Pending':
        return pendingCount;
      case 'Rejected':
        return rejectedCount;
      case 'Sold':
        return soldCount;
      case 'All':
      default:
        return totalCount;
    }
  };

  const handleSelectSidebarView = useCallback((nextView, nextStatus = 'All') => {
    setActiveView(nextView);
    setStatusFilter(nextStatus);
  }, []);

  const handleStatusPillSelect = useCallback((nextStatus) => {
    setStatusFilter(nextStatus);
    if (nextStatus === 'Pending' && activeView === 'catalog') {
      setActiveView('overview');
    }
  }, [activeView]);

  const handleResetFilters = useCallback(() => {
    setSearchQuery('');
    setCategoryFilter('All');
    setStatusFilter(activeView === 'pending' ? 'Pending' : 'All');
  }, [activeView]);

  // Action Triggers with Confirmation Modal (guarded against rapid duplicate opens & self-moderation)
  const requestApprove = useCallback((item) => {
    if (isModeratingRef.current) return;
    if (isListingOwner(user, item)) {
      showToast({
        type: 'warning',
        text: 'Self-moderation blocked: another campus admin must approve or reject your listing.'
      });
      return;
    }
    setConfirmModal({ isOpen: true, type: 'approve', item });
  }, [user, showToast]);

  const requestReject = useCallback((item) => {
    if (isModeratingRef.current) return;
    if (isListingOwner(user, item)) {
      showToast({
        type: 'warning',
        text: 'Self-moderation blocked: another campus admin must approve or reject your listing.'
      });
      return;
    }
    setConfirmModal({ isOpen: true, type: 'reject', item });
  }, [user, showToast]);

  const requestRemove = useCallback((item) => {
    if (isModeratingRef.current) return;
    if (isListingOwner(user, item)) {
      showToast({
        type: 'warning',
        text: 'Self-moderation blocked: manage or delete your own listing from Student Mode -> My Listings.'
      });
      return;
    }
    setConfirmModal({ isOpen: true, type: 'remove', item });
  }, [user, showToast]);

  const closeConfirmModal = useCallback(() => {
    if (isModeratingRef.current) return;
    setConfirmModal({ isOpen: false, type: null, item: null });
  }, []);

  const handleOpenPreview = useCallback((item) => {
    setPreviewModalItem(item);
  }, []);

  const handleClosePreview = useCallback(() => {
    setPreviewModalItem(null);
  }, []);

  const handleSelectRow = useCallback(
    (item, triggerEl = null) => {
      if (triggerEl) lastTriggerRef.current = triggerEl;
      if (isWideDesktop) {
        setSelectedId(String(item.id));
      } else {
        setPreviewModalItem(item);
      }
    },
    [isWideDesktop]
  );

  const handleCloseInspector = useCallback(() => {
    setSelectedId(null);
    if (lastTriggerRef.current && typeof lastTriggerRef.current.focus === 'function') {
      setTimeout(() => lastTriggerRef.current?.focus(), 0);
    }
  }, []);

  const handleApproveFromPreview = useCallback(
    (item) => {
      setPreviewModalItem(null);
      requestApprove(item);
    },
    [requestApprove]
  );

  const handleRejectFromPreview = useCallback(
    (item) => {
      setPreviewModalItem(null);
      requestReject(item);
    },
    [requestReject]
  );

  const handleModalConfirm = async (item, moderationReason = null) => {
    if (isModeratingRef.current) return;
    const { type } = confirmModal;
    isModeratingRef.current = true;
    setIsModerating(true);

    try {
      if (type === 'approve') {
        const isEdit = Boolean(item.hasPendingEdit);
        const resultAction = await dispatch(
          approveListingAction({
            id: item.id,
            currentUser: user,
            expectedUpdatedAt: item.updated_at,
            expectedPendingEditCreatedAt: item.pendingEditCreatedAt ?? null,
            expectedListingVersion: item.version,
            expectedProposalVersion: item.proposalVersion ?? item.pendingEdit?.proposalVersion ?? null,
            hasPendingEdit: isEdit
          })
        );
        if (approveListingAction.fulfilled.match(resultAction)) {
          const updatedItem = resultAction.payload || item;
          if (IS_DEMO_MODE && item.seller_id) {
            const stamp = item.pendingEditCreatedAt || item.updated_at || Date.now();
            appendNotificationForUserId(item.seller_id, {
              eventKey: `admin_approve_${item.id}_${isEdit ? 'edit' : 'new'}_${stamp}`,
              title: isEdit ? 'Listing Edits Approved' : 'Listing Approved',
              desc: isEdit
                ? `Your proposed edits for "${updatedItem.title}" are now live in the catalog.`
                : `Your listing "${updatedItem.title}" was approved and is now live in the catalog.`,
              icon: 'verified',
              listingId: String(item.id),
              linkTo: `/listing/${item.id}`
            });
          } else {
            triggerAdminRefresh();
          }
          showToast({
            type: 'success',
            text: isEdit
              ? `Proposed edits for "${updatedItem.title}" approved and live in catalog!`
              : `Listing "${updatedItem.title}" approved and live in catalog!`
          });
          if (String(expandedDiffId) === String(item.id)) setExpandedDiffId(null);
          if (String(selectedId) === String(item.id)) setSelectedId(null);
          setConfirmModal({ isOpen: false, type: null, item: null });
        } else {
          if (IS_DEMO_MODE) {
            await dispatch(fetchListings({ currentUser: user }));
          } else {
            triggerAdminRefresh();
          }
          setConfirmModal({ isOpen: false, type: null, item: null });
          const isConflict = isConflictPayload(resultAction.payload);
          showToast({
            type: 'error',
            text: isConflict
              ? `Conflict: "${item.title}" changed since you opened it. Latest state refreshed — please review again.`
              : getActionErrorMessage(resultAction.payload, 'Failed to approve listing. Please try again.')
          });
        }
      } else if (type === 'reject') {
        const isEdit = Boolean(item.hasPendingEdit);
        const resultAction = await dispatch(
          rejectListingAction({
            id: item.id,
            currentUser: user,
            expectedUpdatedAt: item.updated_at,
            expectedPendingEditCreatedAt: item.pendingEditCreatedAt ?? null,
            expectedListingVersion: item.version,
            expectedProposalVersion: item.proposalVersion ?? item.pendingEdit?.proposalVersion ?? null,
            hasPendingEdit: isEdit,
            reason: moderationReason
          })
        );
        if (rejectListingAction.fulfilled.match(resultAction)) {
          if (IS_DEMO_MODE && item.seller_id) {
            const stamp = item.pendingEditCreatedAt || item.updated_at || Date.now();
            appendNotificationForUserId(item.seller_id, {
              eventKey: `admin_reject_${item.id}_${isEdit ? 'edit' : 'new'}_${stamp}`,
              title: isEdit ? 'Listing Edits Rejected' : 'Listing Needs Updates',
              desc: isEdit
                ? `Your proposed edits for "${item.title}" were not approved; your live listing remains active.`
                : `Your listing "${item.title}" was not approved by admin review. You can edit and resubmit it.`,
              icon: 'cancel',
              listingId: String(item.id),
              linkTo: `/listing/${item.id}`
            });
          } else {
            triggerAdminRefresh();
          }
          showToast({
            type: 'warning',
            text: isEdit
              ? `Pending edits for "${item.title}" rejected — live listing untouched.`
              : `Listing "${item.title}" rejected (owner can edit & resubmit).`
          });
          if (String(expandedDiffId) === String(item.id)) setExpandedDiffId(null);
          if (String(selectedId) === String(item.id)) setSelectedId(null);
          setConfirmModal({ isOpen: false, type: null, item: null });
        } else {
          if (IS_DEMO_MODE) {
            await dispatch(fetchListings({ currentUser: user }));
          } else {
            triggerAdminRefresh();
          }
          setConfirmModal({ isOpen: false, type: null, item: null });
          const isConflict = isConflictPayload(resultAction.payload);
          showToast({
            type: 'error',
            text: isConflict
              ? `Conflict: "${item.title}" changed since you opened it. Latest state refreshed — please review again.`
              : getActionErrorMessage(resultAction.payload, 'Failed to reject listing. Please try again.')
          });
        }
      } else if (type === 'remove') {
        if (!IS_DEMO_MODE) {
          try {
            await listingsApi.removeListing(item.id, user, {
              expectedListingVersion: item.version,
              reason: moderationReason
            });
            triggerAdminRefresh();
            showToast({
              type: 'success',
              text: `Listing "${item.title}" removed from campus catalog and seller notified.`
            });
            if (String(expandedDiffId) === String(item.id)) setExpandedDiffId(null);
            if (String(selectedId) === String(item.id)) setSelectedId(null);
            setConfirmModal({ isOpen: false, type: null, item: null });
          } catch (err) {
            triggerAdminRefresh();
            setConfirmModal({ isOpen: false, type: null, item: null });
            showToast({
              type: 'error',
              text:
                err?.status === 409
                  ? `Conflict: "${item.title}" changed concurrently. Latest catalog state refreshed.`
                  : err?.message || 'Failed to remove listing. Please try again.'
            });
          }
          return;
        }

        const resultAction = await dispatch(deleteListingAction({ id: item.id, currentUser: user }));
        if (deleteListingAction.fulfilled.match(resultAction)) {
          if (item.seller_id && String(item.seller_id) !== String(user?.id)) {
            appendNotificationForUserId(item.seller_id, {
              eventKey: `admin_remove_${item.id}_${Date.now()}`,
              title: 'Listing Removed by Admin',
              desc: `Your listing "${item.title}" was removed by campus moderation.`,
              icon: 'delete',
              listingId: String(item.id)
            });
          }
          showToast({
            type: 'error',
            text: `Listing "${item.title}" deleted permanently.`
          });
          if (String(expandedDiffId) === String(item.id)) setExpandedDiffId(null);
          if (String(selectedId) === String(item.id)) setSelectedId(null);
          setConfirmModal({ isOpen: false, type: null, item: null });
        } else {
          showToast({
            type: 'error',
            text: getActionErrorMessage(resultAction.payload, 'Failed to delete listing. Please try again.')
          });
        }
      } else if (type === 'reset_data' && IS_DEMO_MODE) {
        resetDatabase();
        await dispatch(fetchListings({ currentUser: user }));
        showToast({
          type: 'success',
          text: 'All demo listings, carts, notifications, and conversations have been reset to factory defaults.'
        });
        if (expandedDiffId) setExpandedDiffId(null);
        setSelectedId(null);
        setConfirmModal({ isOpen: false, type: null, item: null });
      }
    } finally {
      isModeratingRef.current = false;
      setIsModerating(false);
    }
  };

  const handleResetDemoClick = useCallback(() => {
    setConfirmModal({
      isOpen: true,
      type: 'reset_data',
      item: { title: 'UniMart Demo Data' }
    });
  }, []);

  const handleSignOut = useCallback(async () => {
    if (logout) await logout();
    navigate('/login');
  }, [logout, navigate]);

  const toggleViewChanges = (id) => {
    setExpandedDiffId((prev) => (prev === id ? null : id));
  };

  // Pagination for catalog table
  const catalogTotalItems = IS_DEMO_MODE
    ? filteredListings.length
    : Number(backendCatalogState.pagination?.total || filteredListings.length);
  const adminTotalPages = Math.max(1, Math.ceil(catalogTotalItems / ADMIN_PAGE_SIZE));
  const activeAdminPage = Math.min(Math.max(1, adminPage), adminTotalPages);
  const paginatedListings = useMemo(() => {
    if (!IS_DEMO_MODE) return filteredListings;
    const startIdx = (activeAdminPage - 1) * ADMIN_PAGE_SIZE;
    return filteredListings.slice(startIdx, startIdx + ADMIN_PAGE_SIZE);
  }, [filteredListings, activeAdminPage]);

  const hasActiveFilters =
    categoryFilter !== 'All' || searchQuery.trim() !== '' || (activeView !== 'pending' && statusFilter !== 'All');

  const viewTitle =
    activeView === 'pending'
      ? 'Pending approvals'
      : activeView === 'reports'
      ? 'Trust & safety reports'
      : activeView === 'feedback'
      ? 'Website feedback'
      : activeView === 'catalog'
      ? statusFilter === 'All'
        ? 'All marketplace listings'
        : `${statusFilter} listings`
      : 'Review center';

  useEffect(() => {
    document.title = `${viewTitle} — Admin Review Center | UNIMART`;
    return () => {
      document.title = 'UNIMART | College Campus Marketplace';
    };
  }, [viewTitle]);

  const viewSubtitle =
    activeView === 'pending'
      ? 'Evaluate new student submissions and proposed listing updates before publishing.'
      : activeView === 'reports'
      ? 'Investigate student-submitted listing and seller safety reports.'
      : activeView === 'feedback'
      ? 'Review student feature suggestions, bug reports, and usability feedback.'
      : activeView === 'catalog'
      ? 'Browse, check status, inspect, or remove campus listings.'
      : 'Campus moderation queue and listing catalog for student submissions.';

  const showPendingSection = activeView === 'overview' || activeView === 'pending';
  const showCatalogSection = activeView === 'overview' || activeView === 'catalog';
  const showInspectorPane = isWideDesktop && Boolean(selectedItem);

  return (
    <div className="adm-shell">
      <AdminSidebar
        activeView={activeView}
        statusFilter={statusFilter}
        counts={{
          total: totalCount,
          pending: pendingCount,
          approved: approvedCount,
          rejected: rejectedCount,
          sold: soldCount,
          openReports: openReportsCount,
          unreviewedFeedback: unreviewedFeedbackCount
        }}
        onSelectView={handleSelectSidebarView}
        onReturnMarketplace={handleReturnToMarketplace}
        onResetDemo={handleResetDemoClick}
        onToggleTheme={toggleTheme}
        onSignOut={handleSignOut}
        theme={theme}
        user={user}
        canDualMode={canDualMode}
        isMobileOpen={isMobileNavOpen}
        onCloseMobile={() => setIsMobileNavOpen(false)}
      />

      <div className="adm-main-area">
        {/* Compact Operational Header Bar */}
        <header className="adm-topbar">
          <div className="adm-topbar-left">
            <button
              type="button"
              className="adm-icon-btn d-lg-none"
              onClick={() => setIsMobileNavOpen(true)}
              aria-label="Open navigation menu"
              id="adm-mobile-menu-btn"
            >
              <span className="material-symbols-outlined">menu</span>
            </button>

            <div className="adm-breadcrumb">
              <button
                type="button"
                className="adm-breadcrumb-link"
                onClick={handleReturnToMarketplace}
              >
                UniMart
              </button>
              <span className="adm-breadcrumb-sep" aria-hidden="true">/</span>
              <span className="adm-breadcrumb-curr">{viewTitle}</span>
            </div>
          </div>

          <div className="adm-topbar-right">
            <div className="adm-search-field">
              <span className="material-symbols-outlined adm-search-icon" aria-hidden="true">search</span>
              <input
                type="text"
                className="adm-search-input"
                placeholder="Search title, seller, #ID..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Filter listings or sellers"
                id="admin-search-input"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="adm-search-clear"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search filter"
                  title="Clear search filter"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                </button>
              )}
            </div>

            <button
              type="button"
              className="adm-icon-btn d-lg-none"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                {theme === 'dark' ? 'light_mode' : 'dark_mode'}
              </span>
            </button>

            <button
              type="button"
              className="adm-btn adm-btn-outline adm-topbar-mkt-btn"
              onClick={handleReturnToMarketplace}
              id="return-to-marketplace-btn"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>storefront</span>
              <span className="adm-topbar-mkt-label">{canDualMode ? 'Student Mode' : 'Marketplace'}</span>
            </button>
          </div>
        </header>

        <ToastAlert toast={toast} onClose={hideToast} />

        {/* Main Workspace + Contextual Inspector Grid */}
        <div className={`adm-workspace-split ${showInspectorPane ? 'has-inspector' : ''}`}>
          <main id="main-content" tabIndex={-1} className="adm-content">
            {/* Editorial Workspace Header */}
            <div className="adm-page-head">
              <div>
                <h1 className="adm-page-title">{viewTitle}</h1>
                <p className="adm-page-subtitle">{viewSubtitle}</p>
              </div>
              <div className="adm-head-status">
                {activeView === 'overview' && pendingCount > 0 && (
                  <span className="adm-status-chip badge-pending">
                    {pendingCount} awaiting moderation
                  </span>
                )}
                <span className="adm-last-updated" id="admin-last-updated" aria-live="polite">
                  {lastUpdatedAt
                    ? `Updated ${lastUpdatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
                    : 'Syncing...'}
                </span>
                <button
                  type="button"
                  id="admin-refresh-btn"
                  className="adm-btn adm-btn-outline adm-refresh-btn"
                  onClick={triggerAdminRefresh}
                  disabled={isAdminRefreshing}
                  aria-label="Refresh admin listings"
                >
                  <span
                    className={`material-symbols-outlined ${isAdminRefreshing ? 'adm-spin' : ''}`}
                    style={{ fontSize: '16px' }}
                    aria-hidden="true"
                  >
                    refresh
                  </span>
                  <span>{isAdminRefreshing ? 'Refreshing...' : 'Refresh'}</span>
                </button>
              </div>
            </div>

            {/* Restrained Horizontal Statistics Band */}
            <AdminSummaryStrip
              totalCount={totalCount}
              pendingCount={pendingCount}
              pendingNewCount={pendingNewCount}
              pendingEditCount={pendingEditCount}
              approvedCount={approvedCount}
              rejectedCount={rejectedCount}
              soldCount={soldCount}
              openReportsCount={openReportsCount}
              unreviewedFeedbackCount={unreviewedFeedbackCount}
              totalMarketValue={totalMarketValue}
              isLoading={listingsStatus === 'loading'}
              onSelectStatus={handleStatusPillSelect}
              onSelectView={(v) => setActiveView(v)}
            />

            {activeView === 'reports' && (
              <AdminReportsPanel
                user={user}
                refreshNonce={adminRefreshNonce}
                showToast={showToast}
                onOpenListingInCatalog={(lid) => {
                  setActiveView('catalog');
                  setStatusFilter('All');
                  setSelectedId(String(lid));
                }}
                onCountersChanged={triggerAdminRefresh}
              />
            )}

            {activeView === 'feedback' && (
              <AdminFeedbackPanel
                refreshNonce={adminRefreshNonce}
                showToast={showToast}
                onCountersChanged={triggerAdminRefresh}
              />
            )}

            {/* Error State */}
            {listingsStatus === 'failed' && (
              <div className="adm-panel adm-state-panel" role="alert">
                <span className="material-symbols-outlined adm-state-icon is-danger" aria-hidden="true">error</span>
                <h2 className="adm-state-title">Unable to load listings</h2>
                <p className="adm-state-desc">{listingsError || 'Please retry loading the campus catalog.'}</p>
                <button
                  type="button"
                  className="adm-btn adm-btn-primary"
                  onClick={triggerAdminRefresh}
                >
                  Retry
                </button>
              </div>
            )}

            {/* ================= PENDING APPROVALS QUEUE ================= */}
            {showPendingSection && (
              <section className="adm-panel" id="admin-pending-approvals-section" aria-labelledby="pending-queue-heading">
                <div className="adm-panel-header">
                  <div className="adm-panel-title-group">
                    <h2 id="pending-queue-heading" className="adm-panel-title">Pending approvals queue</h2>
                    <span className="adm-count-pill">
                      {visiblePendingQueue.length}
                      {visiblePendingQueue.length !== pendingQueue.length ? ` of ${pendingQueue.length}` : ''}
                    </span>
                  </div>
                  <div className="adm-panel-actions">
                    <select
                      className="adm-select"
                      value={categoryFilter}
                      onChange={(e) => setCategoryFilter(e.target.value)}
                      aria-label="Filter listings by category"
                      id="admin-category-filter"
                    >
                      <option value="All">All categories</option>
                      {categories.map((cat) => (
                        <option key={cat.id} value={cat.id}>
                          {cat.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {listingsStatus === 'loading' && productList.length === 0 ? (
                  <div className="unimart-adm-skeleton-list" role="status" aria-busy="true" aria-label="Loading moderation queue">
                    {[0, 1, 2].map((idx) => (
                      <div key={idx} className="unimart-adm-skeleton-row" aria-hidden="true">
                        <div className="d-flex align-items-center gap-3 flex-grow-1" style={{ minWidth: 0 }}>
                          <div className="unimart-skeleton-block flex-shrink-0" style={{ width: '48px', height: '48px', borderRadius: '10px' }} />
                          <div className="d-flex flex-column gap-2 flex-grow-1" style={{ minWidth: 0 }}>
                            <div className="unimart-skeleton-block" style={{ height: '14px', width: '58%' }} />
                            <div className="unimart-skeleton-block" style={{ height: '11px', width: '36%' }} />
                          </div>
                        </div>
                        <div className="d-flex gap-2 flex-shrink-0">
                          <div className="unimart-skeleton-block" style={{ width: '74px', height: '30px', borderRadius: '999px' }} />
                          <div className="unimart-skeleton-block" style={{ width: '68px', height: '30px', borderRadius: '999px' }} />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : pendingQueue.length === 0 ? (
                  <div className="adm-queue-empty" role="status">
                    <div className="adm-queue-empty-icon" aria-hidden="true">
                      <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>task_alt</span>
                    </div>
                    <div className="adm-queue-empty-text">
                      <h3 className="adm-queue-empty-title">All caught up</h3>
                      <p className="adm-queue-empty-desc">
                        No new student submissions or edited listings are awaiting review right now.
                      </p>
                    </div>
                  </div>
                ) : visiblePendingQueue.length === 0 ? (
                  <div className="adm-state-panel">
                    <span className="material-symbols-outlined adm-state-icon" aria-hidden="true">filter_list_off</span>
                    <h3 className="adm-state-title">No matching pending items</h3>
                    <p className="adm-state-desc">
                      No pending submissions match your current search or category filter.
                    </p>
                    <button type="button" className="adm-btn adm-btn-outline" onClick={handleResetFilters}>
                      Reset filters
                    </button>
                  </div>
                ) : isTableLayout ? (
                  <div className="adm-table-wrap">
                    <table className="adm-table" id="admin-pending-table">
                      <thead>
                        <tr>
                          <th scope="col" className="col-listing">Listing</th>
                          <th scope="col" className="col-type">Submission</th>
                          <th scope="col" className="col-seller">Seller</th>
                          <th scope="col" className="col-price text-end">Price</th>
                          <th scope="col" className="col-actions text-end">Decision</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visiblePendingQueue.map((item) => {
                          const isEdit = Boolean(item.hasPendingEdit);
                          const isDiffOpen = expandedDiffId === item.id;
                          const isSelected = String(selectedItem?.id) === String(item.id);
                          const rowThemeClass = CATEGORY_THEME_MAP[resolveCategoryId(item)] || 'theme-academic';
                          const hasProposedPrice =
                            isEdit &&
                            item.pendingEdit?.price !== undefined &&
                            Number(item.pendingEdit.price) !== Number(item.price);

                          return (
                            <React.Fragment key={item.id}>
                              <tr
                                className={`adm-row ${rowThemeClass} unimart-pending-row unimart-clickable-row ${isSelected ? 'is-selected' : ''}`}
                                tabIndex={0}
                                onClick={(e) => handleSelectRow(item, e.currentTarget)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    handleSelectRow(item, e.currentTarget);
                                  }
                                }}
                                aria-selected={isSelected}
                              >
                                <td className="col-listing">
                                  <div className="adm-item-cell">
                                    <div className="adm-thumb-frame">
                                      <ListingImage
                                        src={item.image}
                                        alt={item.title}
                                        className="adm-thumb"
                                        fallbackIcon={item.icon || 'storefront'}
                                        iconSize={20}
                                      />
                                      {item.photos && item.photos.length > 1 && (
                                        <span className="adm-thumb-count">{item.photos.length}</span>
                                      )}
                                    </div>
                                    <div className="adm-item-text">
                                      <div className="adm-item-title">{item.title}</div>
                                      <div className="adm-item-meta">
                                        <span>#{item.id}</span>
                                        <span aria-hidden="true">·</span>
                                        <span>{item.category}</span>
                                        {item.condition && (
                                          <>
                                            <span aria-hidden="true">·</span>
                                            <span>{item.condition}</span>
                                          </>
                                        )}
                                        {item.notes && (
                                          <>
                                            <span aria-hidden="true">·</span>
                                            <span>{item.notes}</span>
                                          </>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                </td>

                                <td className="col-type">
                                  <div className="adm-type-stack">
                                    <span className={`adm-status-chip ${isEdit ? 'badge-pending' : 'badge-neutral'}`}>
                                      {isEdit ? 'Edit request' : 'New submission'}
                                    </span>
                                    <span className="adm-time-sub">
                                      {formatAdminTimestamp(isEdit ? item.pendingEditCreatedAt || item.created_at : item.created_at, 'Today')}
                                    </span>
                                    {isEdit && (
                                      <button
                                        type="button"
                                        className="adm-inline-link"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          toggleViewChanges(item.id);
                                        }}
                                        aria-expanded={isDiffOpen}
                                        id={`admin-view-changes-btn-${item.id}`}
                                      >
                                        <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>
                                          {isDiffOpen ? 'expand_less' : 'compare_arrows'}
                                        </span>
                                        <span>{isDiffOpen ? 'Hide changes' : 'View changes'}</span>
                                      </button>
                                    )}
                                  </div>
                                </td>

                                <td className="col-seller">
                                  <div className="adm-seller-cell">
                                    <div className="adm-mini-avatar" aria-hidden="true">
                                      {item.seller ? item.seller.charAt(0).toUpperCase() : 'S'}
                                    </div>
                                    <div className="adm-seller-info">
                                      <div className="adm-seller-name">{item.seller}</div>
                                      <div className="adm-seller-id">ID {item.seller_id || 'N/A'}</div>
                                    </div>
                                  </div>
                                </td>

                                <td className="col-price text-end">
                                  <div className="adm-price-val">{formatListingPrice(item.price)}</div>
                                  {hasProposedPrice && (
                                    <div className="adm-price-prop">
                                      to {formatListingPrice(item.pendingEdit.price)}
                                    </div>
                                  )}
                                </td>

                                <td className="col-actions text-end">
                                  <div className="adm-row-actions">
                                    {isListingOwner(user, item) ? (
                                      <span className="adm-self-guard-badge" title="Another campus admin must review your own listing">
                                        Your listing · locked
                                      </span>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          className="adm-btn adm-btn-sm adm-btn-success"
                                          disabled={isModerating}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            requestApprove(item);
                                          }}
                                          title={`Approve ${item.title}`}
                                          id={`admin-approve-btn-${item.id}`}
                                        >
                                          Approve
                                        </button>
                                        <button
                                          type="button"
                                          className="adm-btn adm-btn-sm adm-btn-outline"
                                          disabled={isModerating}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            requestReject(item);
                                          }}
                                          title={`Reject ${item.title}`}
                                          id={`admin-reject-btn-${item.id}`}
                                        >
                                          Reject
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </td>
                              </tr>

                              {isEdit && isDiffOpen && (
                                <tr className="adm-diff-subrow" id={`admin-diff-row-${item.id}`}>
                                  <td colSpan="5">
                                    <AdminEditDiffViewer item={item} />
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  /* Mobile & Tablet Responsive Review Cards (< 992px) */
                  <div className="adm-mobile-list" id="admin-pending-table">
                    {visiblePendingQueue.map((item) => {
                      const isEdit = Boolean(item.hasPendingEdit);
                      const isDiffOpen = expandedDiffId === item.id;
                      const rowThemeClass = CATEGORY_THEME_MAP[resolveCategoryId(item)] || 'theme-academic';
                      return (
                        <article
                          key={item.id}
                          className={`adm-mobile-card ${rowThemeClass} unimart-pending-row`}
                          onClick={() => handleSelectRow(item)}
                        >
                          <div className="adm-mobile-card-top">
                            <div className="adm-thumb-frame">
                              <ListingImage
                                src={item.image}
                                alt={item.title}
                                className="adm-thumb"
                                fallbackIcon={item.icon || 'storefront'}
                                iconSize={20}
                              />
                            </div>
                            <div className="adm-mobile-card-meta">
                              <div className="adm-mobile-card-row1">
                                <span className={`adm-status-chip ${isEdit ? 'badge-pending' : 'badge-neutral'}`}>
                                  {isEdit ? 'Edit request' : 'New submission'}
                                </span>
                                <span className="adm-price-val">{formatListingPrice(item.price)}</span>
                              </div>
                              <h3 className="adm-mobile-card-title">{item.title}</h3>
                              <div className="adm-item-meta">
                                <span>{item.seller}</span>
                                <span aria-hidden="true">·</span>
                                <span>{item.category}</span>
                              </div>
                            </div>
                          </div>

                          <div className="adm-mobile-card-actions" onClick={(e) => e.stopPropagation()}>
                            {isEdit && (
                              <button
                                type="button"
                                className="adm-btn adm-btn-sm adm-btn-outline"
                                onClick={() => toggleViewChanges(item.id)}
                                id={`admin-view-changes-btn-${item.id}`}
                              >
                                {isDiffOpen ? 'Hide changes' : 'View changes'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm adm-btn-outline"
                              onClick={() => handleOpenPreview(item)}
                            >
                              Inspect
                            </button>
                            {isListingOwner(user, item) ? (
                              <span className="adm-self-guard-badge">Your listing · locked</span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-sm adm-btn-outline"
                                  disabled={isModerating}
                                  onClick={() => requestReject(item)}
                                  id={`admin-reject-btn-${item.id}`}
                                >
                                  Reject
                                </button>
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-sm adm-btn-success"
                                  disabled={isModerating}
                                  onClick={() => requestApprove(item)}
                                  id={`admin-approve-btn-${item.id}`}
                                >
                                  Approve
                                </button>
                              </>
                            )}
                          </div>

                          {isEdit && isDiffOpen && (
                            <div
                              className="adm-mobile-diff-wrap"
                              id={`admin-diff-row-${item.id}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <AdminEditDiffViewer item={item} compact />
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            {/* ================= ALL MARKETPLACE LISTINGS CATALOG ================= */}
            {showCatalogSection && (
              <section className="adm-panel" aria-labelledby="all-listings-heading">
                <div className="adm-panel-header adm-catalog-toolbar">
                  <div className="adm-panel-title-group">
                    <h2 id="all-listings-heading" className="adm-panel-title">Marketplace catalog</h2>
                    <span className="adm-count-pill">{catalogTotalItems}</span>
                  </div>

                  <div className="adm-toolbar-controls">
                    <div className="adm-status-tabs" role="tablist" aria-label="Filter catalog by status">
                      {['All', 'Approved', 'Pending', 'Rejected', 'Sold'].map((statusKey) => (
                        <button
                          key={statusKey}
                          type="button"
                          role="tab"
                          aria-selected={statusFilter === statusKey}
                          className={`adm-status-tab ${statusFilter === statusKey ? 'is-active' : ''}`}
                          onClick={() => setStatusFilter(statusKey)}
                          id={`admin-filter-${statusKey.toLowerCase()}`}
                        >
                          <span>{statusKey}</span>
                          <span className="adm-tab-num">{getStatusCount(statusKey)}</span>
                        </button>
                      ))}
                    </div>

                    {!showPendingSection && (
                      <select
                        className="adm-select"
                        value={categoryFilter}
                        onChange={(e) => setCategoryFilter(e.target.value)}
                        aria-label="Filter listings by category"
                        id="admin-category-filter"
                      >
                        <option value="All">All categories</option>
                        {categories.map((cat) => (
                          <option key={cat.id} value={cat.id}>
                            {cat.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>

                {filteredListings.length === 0 ? (
                  <div className="adm-state-panel">
                    <span className="material-symbols-outlined adm-state-icon" aria-hidden="true">inventory_2</span>
                    <h3 className="adm-state-title">No listings found</h3>
                    <p className="adm-state-desc">
                      {searchQuery
                        ? `No listings match "${searchQuery}" in ${statusFilter} status.`
                        : `No listings currently match ${statusFilter} status.`}
                    </p>
                    {hasActiveFilters && (
                      <button type="button" className="adm-btn adm-btn-outline" onClick={handleResetFilters}>
                        Reset filters
                      </button>
                    )}
                  </div>
                ) : isTableLayout ? (
                  <div className="adm-table-wrap">
                    <table className="adm-table" id="admin-listings-table">
                      <thead>
                        <tr>
                          <th scope="col" className="col-listing">Listing</th>
                          <th scope="col" className="col-status">Status</th>
                          <th scope="col" className="col-seller">Seller</th>
                          <th scope="col" className="col-price text-end">Price</th>
                          <th scope="col" className="col-actions text-end">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {paginatedListings.map((item) => {
                          const isSelected = String(selectedItem?.id) === String(item.id);
                          const canQuickApprove = item.status === 'pending' || item.hasPendingEdit;
                          const rowThemeClass = CATEGORY_THEME_MAP[resolveCategoryId(item)] || 'theme-academic';
                          return (
                            <tr
                              key={item.id}
                              className={`adm-row ${rowThemeClass} unimart-clickable-row ${isSelected ? 'is-selected' : ''}`}
                              tabIndex={0}
                              onClick={(e) => handleSelectRow(item, e.currentTarget)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleSelectRow(item, e.currentTarget);
                                }
                              }}
                              aria-selected={isSelected}
                            >
                              <td className="col-listing">
                                <div className="adm-item-cell">
                                  <div className="adm-thumb-frame">
                                    <ListingImage
                                      src={item.image}
                                      alt={item.title}
                                      className="adm-thumb"
                                      fallbackIcon={item.icon || 'storefront'}
                                      iconSize={20}
                                    />
                                  </div>
                                  <div className="adm-item-text">
                                    <div className="adm-item-title">{item.title}</div>
                                    <div className="adm-item-meta">
                                      <span>#{item.id}</span>
                                      <span aria-hidden="true">·</span>
                                      <span>{item.category}</span>
                                      {item.condition && (
                                        <>
                                          <span aria-hidden="true">·</span>
                                          <span>{item.condition}</span>
                                        </>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              </td>

                              <td className="col-status">
                                <StatusTag item={item} />
                              </td>

                              <td className="col-seller">
                                <div className="adm-seller-cell">
                                  <div className="adm-mini-avatar" aria-hidden="true">
                                    {item.seller ? item.seller.charAt(0).toUpperCase() : 'S'}
                                  </div>
                                  <div className="adm-seller-info">
                                    <div className="adm-seller-name">{item.seller}</div>
                                    <div className="adm-seller-id">ID {item.seller_id || 'N/A'}</div>
                                  </div>
                                </div>
                              </td>

                              <td className="col-price text-end">
                                <div className="adm-price-val">{formatListingPrice(item.price)}</div>
                                {item.origPrice && Number(item.origPrice) > Number(item.price) && (
                                  <div className="adm-price-strike">
                                    ₹{Number(item.origPrice).toLocaleString('en-IN')}
                                  </div>
                                )}
                              </td>

                              <td className="col-actions text-end">
                                <div className="adm-row-actions">
                                  {isListingOwner(user, item) ? (
                                    <span className="adm-self-guard-badge" title="Manage your own listing in Student Mode -> My Listings">
                                      Your listing · locked
                                    </span>
                                  ) : (
                                    <>
                                      {canQuickApprove && (
                                        <button
                                          type="button"
                                          className="adm-btn adm-btn-sm adm-btn-success"
                                          disabled={isModerating}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            requestApprove(item);
                                          }}
                                          title={`Approve ${item.title}`}
                                          id={`admin-table-approve-btn-${item.id}`}
                                        >
                                          Approve
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className="adm-btn adm-btn-sm adm-btn-danger-outline"
                                        disabled={isModerating}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          requestRemove(item);
                                        }}
                                        title={`Remove ${item.title}`}
                                        id={`admin-remove-btn-${item.id}`}
                                      >
                                        Remove
                                      </button>
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="adm-mobile-list" id="admin-listings-table">
                    {paginatedListings.map((item) => {
                      const canQuickApprove = item.status === 'pending' || item.hasPendingEdit;
                      const rowThemeClass = CATEGORY_THEME_MAP[resolveCategoryId(item)] || 'theme-academic';
                      return (
                        <article
                          key={item.id}
                          className={`adm-mobile-card ${rowThemeClass}`}
                          onClick={() => handleSelectRow(item)}
                        >
                          <div className="adm-mobile-card-top">
                            <div className="adm-thumb-frame">
                              <ListingImage
                                src={item.image}
                                alt={item.title}
                                className="adm-thumb"
                                fallbackIcon={item.icon || 'storefront'}
                                iconSize={20}
                              />
                            </div>
                            <div className="adm-mobile-card-meta">
                              <div className="adm-mobile-card-row1">
                                <StatusTag item={item} />
                                <span className="adm-price-val">{formatListingPrice(item.price)}</span>
                              </div>
                              <h3 className="adm-mobile-card-title">{item.title}</h3>
                              <div className="adm-item-meta">
                                <span>{item.seller}</span>
                                <span aria-hidden="true">·</span>
                                <span>{item.category}</span>
                              </div>
                            </div>
                          </div>

                          <div className="adm-mobile-card-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm adm-btn-outline"
                              onClick={() => handleOpenPreview(item)}
                            >
                              Inspect
                            </button>
                            {isListingOwner(user, item) ? (
                              <span className="adm-self-guard-badge">Your listing · locked</span>
                            ) : (
                              <>
                                {canQuickApprove && (
                                  <button
                                    type="button"
                                    className="adm-btn adm-btn-sm adm-btn-success"
                                    disabled={isModerating}
                                    onClick={() => requestApprove(item)}
                                    id={`admin-table-approve-btn-${item.id}`}
                                  >
                                    Approve
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-sm adm-btn-danger-outline"
                                  disabled={isModerating}
                                  onClick={() => requestRemove(item)}
                                  id={`admin-remove-btn-${item.id}`}
                                >
                                  Remove
                                </button>
                              </>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}

                {catalogTotalItems > ADMIN_PAGE_SIZE && (
                  <div className="adm-pagination-bar">
                    <Pagination
                      currentPage={activeAdminPage}
                      totalItems={catalogTotalItems}
                      pageSize={ADMIN_PAGE_SIZE}
                      onPageChange={setAdminPage}
                      itemLabel="listings"
                      targetScrollId="admin-listings-table"
                    />
                  </div>
                )}
              </section>
            )}
          </main>

          {/* Contextual Desktop Listing Inspector (Docked >= 1440px, Slide-over 1200-1439px) */}
          {showInspectorPane && (
            <>
              <div
                className="adm-inspector-backdrop"
                aria-hidden="true"
                onClick={handleCloseInspector}
              />
              <AdminListingInspector
                key={selectedItem.id}
                item={selectedItem}
                isOwnListing={isListingOwner(user, selectedItem)}
                isModerating={isModerating}
                onClose={handleCloseInspector}
                onExpandPreview={handleOpenPreview}
                onApprove={requestApprove}
                onReject={requestReject}
                onRemove={requestRemove}
              />
            </>
          )}
        </div>
      </div>

      {/* Confirmation Dialog */}
      <AdminConfirmModal
        isOpen={confirmModal.isOpen}
        type={confirmModal.type}
        item={confirmModal.item}
        isProcessing={isModerating}
        onConfirm={handleModalConfirm}
        onCancel={closeConfirmModal}
      />

      {/* Full Preview / Side-by-Side Comparison Modal (lazy loaded) */}
      {previewModalItem && (
        <Suspense fallback={null}>
          <AdminPreviewModal
            key={`${previewModalItem.id}_${previewModalItem.hasPendingEdit ? 'edit' : 'new'}`}
            isOpen={Boolean(previewModalItem)}
            item={previewModalItem}
            isOwnListing={isListingOwner(user, previewModalItem)}
            onClose={handleClosePreview}
            onApprove={handleApproveFromPreview}
            onReject={handleRejectFromPreview}
          />
        </Suspense>
      )}
    </div>
  );
}
