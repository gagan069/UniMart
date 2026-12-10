import React, { useState } from 'react';

/**
 * Shared image component with clean themed icon fallback on missing or failed image load.
 * Resets error state automatically whenever `src` changes (no useEffect cascade, no onError loops).
 */
export default function ListingImage({
  src,
  alt = '',
  className = '',
  fallbackClassName = '',
  fallbackIcon = 'image',
  iconSize = 24,
  loading = 'lazy',
  decoding = 'async',
  fetchPriority,
  style
}) {
  const [failedSrc, setFailedSrc] = useState(null);
  const hasError = !src || failedSrc === src;

  if (hasError) {
    return (
      <div
        className={`unimart-img-fallback-box ${fallbackClassName} ${className}`.trim()}
        style={style}
        role="img"
        aria-label={alt || 'Product image unavailable'}
      >
        <span className="material-symbols-outlined" style={{ fontSize: `${iconSize}px` }}>
          {fallbackIcon}
        </span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      loading={loading}
      decoding={decoding}
      fetchPriority={fetchPriority}
      style={style}
      onError={() => setFailedSrc(src)}
    />
  );
}
