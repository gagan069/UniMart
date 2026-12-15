import React from 'react';
import { IS_PUBLIC_SHOWCASE } from '../lib/demoMode.js';

export default function DemoShowcaseBanner({ compact = false }) {
  if (!IS_PUBLIC_SHOWCASE) return null;

  return (
    <div
      className={`unimart-demo-showcase-banner${compact ? ' is-compact' : ''}`}
      role="status"
      aria-live="polite"
    >
      <span className="material-symbols-outlined unimart-demo-showcase-icon" aria-hidden="true">
        science
      </span>
      <span className="unimart-demo-showcase-text">
        Interactive project demo — data is stored in this browser. Live authentication and cross-device messaging are available in the full-stack version.
      </span>
    </div>
  );
}
