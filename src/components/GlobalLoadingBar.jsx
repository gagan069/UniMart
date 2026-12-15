import React, { useEffect, useState } from 'react';
import { useIsBlockingLoading } from '../lib/loadingTracker.js';

const SHOW_DELAY_MS = 100;

export default function GlobalLoadingBar() {
  const isBlocking = useIsBlockingLoading();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!isBlocking) {
      const resetTimer = setTimeout(() => setVisible(false), 0);
      return () => clearTimeout(resetTimer);
    }
    const showTimer = setTimeout(() => setVisible(true), SHOW_DELAY_MS);
    return () => clearTimeout(showTimer);
  }, [isBlocking]);

  if (!visible) return null;

  return (
    <div
      id="unimart-global-loading-bar"
      className="unimart-global-loading-bar"
      role="progressbar"
      aria-busy="true"
      aria-label="Loading UniMart page"
    >
      <div className="unimart-global-loading-indicator" />
    </div>
  );
}
