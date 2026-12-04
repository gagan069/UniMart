import React from 'react';
import ListingImage from '../ListingImage.jsx';
import { computeListingDiff } from '../../lib/adminReviewUtils.js';

export default function AdminEditDiffViewer({ item, compact = false }) {
  const diff = computeListingDiff(item);
  if (!diff) return null;

  const { diffFields, currentPhotos, proposedPhotos, isPhotosChanged, changedCount } = diff;

  return (
    <div className={`adm-diff-panel ${compact ? 'is-compact' : ''}`}>
      <div className="adm-diff-header">
        <div className="adm-diff-title-group">
          <span className="material-symbols-outlined adm-diff-icon" aria-hidden="true">
            compare_arrows
          </span>
          <h4 className="adm-diff-heading">Proposed changes</h4>
        </div>
        <span className="adm-diff-counter">
          {changedCount} {changedCount === 1 ? 'field changed' : 'fields changed'}
        </span>
      </div>

      <div className="table-responsive">
        <table className="adm-diff-table">
          <thead>
            <tr>
              <th scope="col" className="col-field">Field</th>
              <th scope="col" className="col-before">Current</th>
              <th scope="col" className="col-after">Proposed</th>
              {!compact && <th scope="col" className="col-state text-end">Status</th>}
            </tr>
          </thead>
          <tbody>
            {diffFields.map((field) => (
              <tr key={field.key} className={field.isChanged ? 'is-modified' : 'is-unchanged'}>
                <td className="adm-diff-field-name">{field.label}</td>
                <td className={field.isChanged ? 'adm-diff-prev' : 'adm-diff-muted'}>
                  {field.current}
                </td>
                <td className={field.isChanged ? 'adm-diff-next' : 'adm-diff-muted'}>
                  {field.proposed}
                </td>
                {!compact && (
                  <td className="text-end">
                    <span className={`adm-diff-state-tag ${field.isChanged ? 'tag-changed' : 'tag-same'}`}>
                      {field.isChanged ? 'Changed' : 'Unchanged'}
                    </span>
                  </td>
                )}
              </tr>
            ))}

            <tr className={isPhotosChanged ? 'is-modified' : 'is-unchanged'}>
              <td className="adm-diff-field-name">Photos</td>
              <td>
                <div className="adm-diff-photos-row">
                  {currentPhotos.map((url, idx) => (
                    <ListingImage
                      key={`curr-${idx}`}
                      src={url}
                      alt={`Current ${idx + 1}`}
                      className="adm-diff-photo-thumb"
                      fallbackIcon="broken_image"
                      iconSize={16}
                    />
                  ))}
                  <span className="adm-diff-photo-count">({currentPhotos.length})</span>
                </div>
              </td>
              <td>
                <div className="adm-diff-photos-row">
                  {proposedPhotos.map((url, idx) => (
                    <ListingImage
                      key={`prop-${idx}`}
                      src={url}
                      alt={`Proposed ${idx + 1}`}
                      className={`adm-diff-photo-thumb ${isPhotosChanged ? 'is-updated' : ''}`}
                      fallbackIcon="broken_image"
                      iconSize={16}
                    />
                  ))}
                  <span className={`adm-diff-photo-count ${isPhotosChanged ? 'is-updated' : ''}`}>
                    ({proposedPhotos.length})
                  </span>
                </div>
              </td>
              {!compact && (
                <td className="text-end">
                  <span className={`adm-diff-state-tag ${isPhotosChanged ? 'tag-changed' : 'tag-same'}`}>
                    {isPhotosChanged ? 'Changed' : 'Unchanged'}
                  </span>
                </td>
              )}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
