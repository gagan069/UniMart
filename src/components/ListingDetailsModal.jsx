import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import ListingDetailsPage from '../pages/ListingDetailsPage';
import { useFocusTrap } from '../hooks/useFocusTrap';
import './ListingDetailsModal.css';

export default function ListingDetailsModal() {
  const navigate = useNavigate();
  const location = useLocation();
  const [isExiting, setIsExiting] = useState(false);
  const dialogRef = useRef(null);
  const closeTimerRef = useRef(null);

  const handleClose = useCallback(() => {
    if (isExiting) return;
    setIsExiting(true);
    closeTimerRef.current = setTimeout(() => {
      if (location.state?.backgroundLocation) {
        navigate(-1);
      } else {
        navigate(location.state?.from || '/', { replace: true });
      }
    }, 210);
  }, [isExiting, location.state, navigate]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose]);

  useFocusTrap(dialogRef, true);

  return (
    <div
      className={`unimart-listing-modal-backdrop ${isExiting ? 'is-exiting' : ''}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleClose();
        }
      }}
      role="presentation"
    >
      <div
        ref={dialogRef}
        className={`unimart-listing-modal ${isExiting ? 'is-exiting' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="Product details"
      >
        <button
          type="button"
          className="unimart-listing-modal-close"
          onClick={handleClose}
          aria-label="Close product details"
        >
          <span className="material-symbols-outlined">close</span>
        </button>
        <div className="unimart-listing-modal-body">
          <ListingDetailsPage isModal={true} onClose={handleClose} />
        </div>
      </div>
    </div>
  );
}
