import React, { memo, useEffect } from 'react';
import { IS_DEMO_MODE } from '../../lib/demoMode.js';

const AdminSidebar = memo(function AdminSidebar({
  activeView,
  statusFilter,
  counts,
  onSelectView,
  onReturnMarketplace,
  onResetDemo,
  onToggleTheme,
  onSignOut,
  theme,
  user,
  canDualMode = false,
  isMobileOpen,
  onCloseMobile
}) {
  useEffect(() => {
    if (!isMobileOpen) return;
    const handleKey = (e) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isMobileOpen, onCloseMobile]);

  const navItems = [
    {
      id: 'overview',
      label: 'Overview',
      icon: 'space_dashboard',
      count: null,
      isActive: activeView === 'overview'
    },
    {
      id: 'pending',
      label: 'Pending review',
      icon: 'pending_actions',
      count: counts.pending,
      highlight: counts.pending > 0,
      isActive: activeView === 'pending'
    },
    {
      id: 'catalog-all',
      label: 'All listings',
      icon: 'inventory_2',
      count: counts.total,
      isActive: activeView === 'catalog' && statusFilter === 'All'
    },
    {
      id: 'catalog-approved',
      label: 'Approved',
      icon: 'check_circle',
      count: counts.approved,
      isActive: activeView === 'catalog' && statusFilter === 'Approved'
    },
    {
      id: 'catalog-rejected',
      label: 'Rejected',
      icon: 'block',
      count: counts.rejected,
      isActive: activeView === 'catalog' && statusFilter === 'Rejected'
    },
    {
      id: 'catalog-sold',
      label: 'Sold archive',
      icon: 'sell',
      count: counts.sold,
      isActive: activeView === 'catalog' && statusFilter === 'Sold'
    },
    {
      id: 'reports',
      label: 'Reports',
      icon: 'flag',
      count: counts.openReports || 0,
      highlight: (counts.openReports || 0) > 0,
      isActive: activeView === 'reports'
    },
    {
      id: 'feedback',
      label: 'Feedback',
      icon: 'rate_review',
      count: counts.unreviewedFeedback || 0,
      highlight: (counts.unreviewedFeedback || 0) > 0,
      isActive: activeView === 'feedback'
    }
  ];

  const handleNavClick = (item) => {
    if (item.id === 'overview') onSelectView('overview', 'All');
    else if (item.id === 'pending') onSelectView('pending', 'Pending');
    else if (item.id === 'catalog-all') onSelectView('catalog', 'All');
    else if (item.id === 'catalog-approved') onSelectView('catalog', 'Approved');
    else if (item.id === 'catalog-rejected') onSelectView('catalog', 'Rejected');
    else if (item.id === 'catalog-sold') onSelectView('catalog', 'Sold');
    else if (item.id === 'reports') onSelectView('reports', 'All');
    else if (item.id === 'feedback') onSelectView('feedback', 'All');
    if (isMobileOpen) onCloseMobile();
  };

  const initials = (user?.name || 'A')
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');

  const sidebarBody = (
    <div className="adm-sidebar-inner">
      <div className="adm-brand-block">
        <button
          type="button"
          className="adm-brand-btn"
          onClick={onReturnMarketplace}
          title="Return to UniMart Marketplace"
        >
          <span className="adm-brand-mark" aria-hidden="true">U</span>
          <span className="adm-brand-text">
            <span className="adm-brand-name">UNIMART</span>
            <span className="adm-brand-sub">Review Center</span>
          </span>
        </button>

        {isMobileOpen && (
          <button
            type="button"
            className="adm-icon-btn d-lg-none"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        )}
      </div>

      <nav className="adm-nav-group" aria-label="Admin workspace views">
        <div className="adm-nav-section-label">Moderation</div>
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            id={`adm-nav-${item.id}`}
            className={`adm-nav-item ${item.isActive ? 'is-active' : ''}`}
            aria-current={item.isActive ? 'page' : undefined}
            onClick={() => handleNavClick(item)}
          >
            <span className="material-symbols-outlined adm-nav-icon" aria-hidden="true">
              {item.icon}
            </span>
            <span className="adm-nav-label">{item.label}</span>
            {item.count !== null && (
              <span className={`adm-nav-count ${item.highlight ? 'is-attention' : ''}`}>
                {item.count}
              </span>
            )}
          </button>
        ))}
      </nav>

      <div className="adm-sidebar-footer">
        <div className="adm-nav-section-label">Workspace</div>
        <button
          type="button"
          className="adm-nav-item"
          id="adm-sidebar-marketplace-btn"
          onClick={onReturnMarketplace}
        >
          <span className="material-symbols-outlined adm-nav-icon" aria-hidden="true">storefront</span>
          <span className="adm-nav-label">{canDualMode ? 'Student Mode' : 'Marketplace'}</span>
        </button>

        <button
          type="button"
          className="adm-nav-item"
          onClick={onToggleTheme}
        >
          <span className="material-symbols-outlined adm-nav-icon" aria-hidden="true">
            {theme === 'dark' ? 'light_mode' : 'dark_mode'}
          </span>
          <span className="adm-nav-label">{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
        </button>

        {IS_DEMO_MODE && (
          <button
            type="button"
            className="adm-nav-item adm-nav-item-subtle"
            onClick={() => {
              onResetDemo();
              if (isMobileOpen) onCloseMobile();
            }}
          >
            <span className="material-symbols-outlined adm-nav-icon" aria-hidden="true">restart_alt</span>
            <span className="adm-nav-label">Reset demo data</span>
          </button>
        )}

        <div className="adm-user-card">
          <div className="adm-user-avatar" aria-hidden="true">{initials}</div>
          <div className="adm-user-meta">
            <div className="adm-user-name text-truncate">{user?.name || 'Campus Admin'}</div>
            <div className="adm-user-email text-truncate">{user?.email || 'admin@chitkara.edu.in'}</div>
          </div>
          {onSignOut && (
            <button
              type="button"
              className="adm-icon-btn adm-signout-btn"
              onClick={onSignOut}
              title="Sign out"
              aria-label="Sign out"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>logout</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside className="adm-sidebar d-none d-lg-flex" aria-label="Admin sidebar navigation">
        {sidebarBody}
      </aside>

      {isMobileOpen && (
        <div
          className="adm-drawer-backdrop d-lg-none"
          role="dialog"
          aria-modal="true"
          aria-label="Admin navigation menu"
          onClick={onCloseMobile}
        >
          <aside className="adm-sidebar adm-sidebar-drawer" onClick={(e) => e.stopPropagation()}>
            {sidebarBody}
          </aside>
        </div>
      )}
    </>
  );
});

export default AdminSidebar;
