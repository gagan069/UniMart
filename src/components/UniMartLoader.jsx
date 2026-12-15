import React from 'react';
import './UniMartLoader.css';

export default function UniMartLoader({
  fullscreen = true,
  exiting = false,
  statusText = 'Preparing campus marketplace...'
}) {
  const containerClass = fullscreen
    ? `unimart-loader-overlay${exiting ? ' is-exiting' : ''}`
    : 'unimart-loader-inline';

  return (
    <div
      className={containerClass}
      role="status"
      aria-live="polite"
      aria-label={statusText}
      aria-hidden={fullscreen && exiting ? 'true' : undefined}
    >
      <div className="unimart-loader-card">
        <div className="unimart-loader-emblem-wrap" aria-hidden="true">
          <div className="unimart-loader-ring" />
          <div className="unimart-loader-emblem">
            <span
              className="material-symbols-outlined"
              style={{ fontSize: '30px', color: '#ffffff' }}
            >
              local_mall
            </span>
          </div>
        </div>

        <div className="unimart-loader-wordmark">
          UNI<span className="unimart-loader-wordmark-accent">MART</span>
        </div>
        <p className="unimart-loader-tagline">Chitkara Campus Marketplace</p>

        <div className="unimart-loader-progress-track" aria-hidden="true">
          <div className="unimart-loader-progress-fill" />
        </div>

        <p className="unimart-loader-status">{statusText}</p>
      </div>
    </div>
  );
}
