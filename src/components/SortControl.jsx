import React from 'react';
import { SORT_OPTIONS } from '../lib/listingUtils.js';

export default function SortControl({ sortBy = 'default', onChange }) {
  return (
    <div className="unimart-sort-control">
      <span className="material-symbols-outlined unimart-sort-icon" aria-hidden="true">
        swap_vert
      </span>
      <label htmlFor="marketplace-sort-select" className="visually-hidden">
        Sort marketplace listings
      </label>
      <select
        id="marketplace-sort-select"
        className="unimart-sort-select"
        value={sortBy}
        onChange={(e) => onChange && onChange(e.target.value)}
        aria-label="Sort listings"
      >
        {SORT_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  );
}
