import React, { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore, lazy, Suspense } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSelector, useDispatch } from 'react-redux';
import { useAuth } from '../context/authContextState.js';
import { useTheme } from '../context/themeContextState.js';
import {
  fetchListings,
  approveListing as approveListingAction,
  rejectListing as rejectListingAction,
  deleteListing as deleteListingAction
} from '../store/slices/listingsSlice.js';
import {
  selectAllListings,
  selectListingsStatus,
  selectListingsError
} from '../store/selectors.js';
import { useToast } from '../hooks/useToast.js';
import ToastAlert from '../components/ToastAlert.jsx';
import ListingImage from '../components/ListingImage.jsx';
import AdminSidebar from '../components/admin/AdminSidebar.jsx';
import AdminSummaryStrip from '../components/admin/AdminSummaryStrip.jsx';
import AdminListingInspector from '../components/admin/AdminListingInspector.jsx';
import AdminConfirmModal from '../components/admin/AdminConfirmModal.jsx';
import AdminEditDiffViewer from '../components/admin/AdminEditDiffViewer.jsx';
import Pagination from '../components/Pagination.jsx';
import { categories } from '../lib/categories.js';
import { CATEGORY_THEME_MAP, resolveCategoryId, formatListingPrice } from '../lib/constants.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { formatAdminTimestamp } from '../lib/adminReviewUtils.js';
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
  const { user, logout } = useAuth();
  const dispatch = useDispatch();
  const productList = useSelector(selectAllListings);
  const listingsStatus = useSelector(selectListingsStatus);
  const listingsError = useSelector(selectListingsError);
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();

  const isWideDesktop = useMediaQuery('(min-width: 1200px)');
  const isTableLayout = useMediaQuery('(min-width: 992px)');

  const { toast, showToast, hideToast } = useToast(3500);

  const [activeView, setActiveView] = useState('overview'); // 'overview' | 'pending' | 'catalog'
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('All'); // 'All' | 'Approved' | 'Pending' | 'Rejected' | 'Sold'
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [expandedDiffId, setExpandedDiffId] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isModerating, setIsModerating] = useState(false);
  const isModeratingRef = useRef(false);
  const lastTriggerRef = useRef(null);

  const [adminPage, setAdminPage] = useState(1);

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
    dispatch(fetchListings({ currentUser: user }));
  }, [dispatch, user]);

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

  // Derived moderation & catalog metrics from authoritative Redux list
  const {
    pendingQueue,
    pendingNewCount,
    pendingEditCount,
    approvedCount,
    rejectedCount,
    soldCount,
    totalMarketValue
  } = useMemo(() => {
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

  const totalCount = productList.length;
  const pendingCount = pendingQueue.length;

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

  const visiblePendingQueue = useMemo(
    () => pendingQueue.filter(matchesSearchAndCategory),
    [pendingQueue, matchesSearchAndCategory]
  );

  const filteredListings = useMemo(() => {
    return productList.filter((item) => {
      if (statusFilter === 'Approved' && item.status !== 'approved') return false;
      if (statusFilter === 'Pending' && !(item.status === 'pending' || item.hasPendingEdit)) return false;
      if (statusFilter === 'Rejected' && item.status !== 'rejected') return false;
      if (statusFilter === 'Sold' && item.status !== 'sold') return false;
      return matchesSearchAndCategory(item);
    });
  }, [productList, statusFilter, matchesSearchAndCategory]);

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

  // Action Triggers with Confirmation Modal (guarded against rapid duplicate opens)
  const requestApprove = useCallback((item) => {
    if (isModeratingRef.current) return;
    setConfirmModal({ isOpen: true, type: 'approve', item });
  }, []);

  const requestReject = useCallback((item) => {
    if (isModeratingRef.current) return;
    setConfirmModal({ isOpen: true, type: 'reject', item });
  }, []);

  const requestRemove = useCallback((item) => {
    if (isModeratingRef.current) return;
    setConfirmModal({ isOpen: true, type: 'remove', item });
  }, []);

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

  const handleModalConfirm = async (item) => {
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
            expectedPendingEditCreatedAt: item.pendingEditCreatedAt ?? null
          })
        );
        if (approveListingAction.fulfilled.match(resultAction)) {
          const updatedItem = resultAction.payload || item;
          const stamp = item.pendingEditCreatedAt || item.updated_at || Date.now();
          if (item.seller_id) {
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
          await dispatch(fetchListings({ currentUser: user }));
          setConfirmModal({ isOpen: false, type: null, item: null });
          showToast({
            type: 'error',
            text: resultAction.payload || 'Failed to approve listing. Please try again.'
          });
        }
      } else if (type === 'reject') {
        const isEdit = Boolean(item.hasPendingEdit);
        const resultAction = await dispatch(
          rejectListingAction({
            id: item.id,
            currentUser: user,
            expectedUpdatedAt: item.updated_at,
            expectedPendingEditCreatedAt: item.pendingEditCreatedAt ?? null
          })
        );
        if (rejectListingAction.fulfilled.match(resultAction)) {
          const stamp = item.pendingEditCreatedAt || item.updated_at || Date.now();
          if (item.seller_id) {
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
          await dispatch(fetchListings({ currentUser: user }));
          setConfirmModal({ isOpen: false, type: null, item: null });
          showToast({
            type: 'error',
            text: resultAction.payload || 'Failed to reject listing. Please try again.'
          });
        }
      } else if (type === 'remove') {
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
            text: resultAction.payload || 'Failed to delete listing. Please try again.'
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
  const adminTotalPages = Math.max(1, Math.ceil(filteredListings.length / ADMIN_PAGE_SIZE));
  const activeAdminPage = Math.min(Math.max(1, adminPage), adminTotalPages);
  const adminStartIndex = (activeAdminPage - 1) * ADMIN_PAGE_SIZE;
  const paginatedListings = filteredListings.slice(adminStartIndex, adminStartIndex + ADMIN_PAGE_SIZE);

  const hasActiveFilters =
    categoryFilter !== 'All' || searchQuery.trim() !== '' || (activeView !== 'pending' && statusFilter !== 'All');

  const viewTitle =
    activeView === 'pending'
      ? 'Pending approvals'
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
          sold: soldCount
        }}
        onSelectView={handleSelectSidebarView}
        onReturnMarketplace={() => navigate('/')}
        onResetDemo={handleResetDemoClick}
        onToggleTheme={toggleTheme}
        onSignOut={handleSignOut}
        theme={theme}
        user={user}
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
                onClick={() => navigate('/')}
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
              onClick={() => navigate('/')}
              id="return-to-marketplace-btn"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>storefront</span>
              <span className="adm-topbar-mkt-label">Marketplace</span>
            </button>
          </div>
        </header>

        {!IS_DEMO_MODE && (
          <div
            id="admin-backend-boundary-notice"
            className="alert alert-info border rounded-3 py-2 px-3 mb-3 small d-flex align-items-center gap-2"
            role="status"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified_user</span>
            <span>
              Identity &amp; Admin RBAC are live on MySQL (M3). Catalog moderation writes are preview-only until M4 — database moderation is disabled in Backend Mode.
            </span>
          </div>
        )}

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
              {activeView === 'overview' && pendingCount > 0 && (
                <div className="adm-head-status">
                  <span className="adm-status-chip badge-pending">
                    {pendingCount} awaiting moderation
                  </span>
                </div>
              )}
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
              totalMarketValue={totalMarketValue}
              isLoading={listingsStatus === 'loading'}
              onSelectStatus={handleStatusPillSelect}
            />

            {/* Error State */}
            {listingsStatus === 'failed' && (
              <div className="adm-panel adm-state-panel" role="alert">
                <span className="material-symbols-outlined adm-state-icon is-danger" aria-hidden="true">error</span>
                <h2 className="adm-state-title">Unable to load listings</h2>
                <p className="adm-state-desc">{listingsError || 'Please retry loading the campus catalog.'}</p>
                <button
                  type="button"
                  className="adm-btn adm-btn-primary"
                  onClick={() => dispatch(fetchListings({ currentUser: user }))}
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
                  <div className="adm-state-panel">
                    <div className="spinner-border spinner-border-sm mb-2" role="status" aria-hidden="true" />
                    <p className="adm-state-desc mb-0">Loading moderation queue...</p>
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
                    <span className="adm-count-pill">{filteredListings.length}</span>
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
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}

                {filteredListings.length > ADMIN_PAGE_SIZE && (
                  <div className="adm-pagination-bar">
                    <Pagination
                      currentPage={activeAdminPage}
                      totalItems={filteredListings.length}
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
            onClose={handleClosePreview}
            onApprove={handleApproveFromPreview}
            onReject={handleRejectFromPreview}
          />
        </Suspense>
      )}
    </div>
  );
}
