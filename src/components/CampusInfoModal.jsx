import React, { useEffect, useRef } from 'react';

const INFO_CONTENT = {
  safety: {
    icon: 'verified_user',
    title: 'Campus Meetup Safety Guidance',
    intro: 'General safety suggestions for student-to-student exchanges inside campus.',
    points: [
      'Prefer daytime exchanges in busy, open campus areas such as Library Entrance, Square One, Food Court, or Gate No. 4.',
      'Inspect textbooks, calculators, electronics, and handmade items thoroughly in person before paying via UPI or cash.',
      'Use UniMart campus chat to confirm item condition, exact meetup spot, and timing before meeting.',
      'Report any suspicious listing behavior to campus student moderators or review teams via official college channels.'
    ]
  },
  guidelines: {
    icon: 'gavel',
    title: 'Student Marketplace Guidelines & Prototype Notice',
    intro: 'How UniMart works in this campus frontend prototype.',
    points: [
      'Peer-to-Peer Only: Listings are shared directly by students; UniMart is an exchange discovery board, not a payment processor.',
      'Moderation Queue: New submissions and non-price edits start in Pending status until reviewed in the Admin portal.',
      'Respectful Conduct: Only list accurate item descriptions, real photos you captured, and fair student pricing.',
      'Prototype Data Boundary: Accounts, listings, cart selections, wishlists, notifications, and messages in this build are persisted locally in your browser via localStorage.'
    ]
  },
  makers: {
    icon: 'palette',
    title: 'Student Maker & Handmade Guidelines',
    intro: 'Standards for students offering art, crafts, and custom accessories on campus.',
    points: [
      'Showcase your own original artwork, crochet pieces, tote bags, posters, or student-crafted projects with honest descriptions.',
      'Set transparent pricing and realistic lead times for made-to-order pieces via UniMart campus chat.',
      'Arrange handoffs in well-lit daytime campus spaces and collect payment directly in person via cash or UPI.',
      'Keep listing status updated by marking finished one-off items as Sold once exchanged.'
    ]
  },
  terms: {
    icon: 'description',
    title: 'Campus Prototype Terms & Data Notice',
    intro: 'Important information about using this UniMart student showcase.',
    points: [
      'Student-Only Scope: Designed for verified campus students; listings are not binding commercial transactions.',
      'Local Persistence Only: In this frontend demo, demo accounts, listings, saved items, cart items, chats, and notifications stay in your browser storage.',
      'Safety First: Always verify item condition during an in-person campus meetup before completing cash or UPI transfers.',
      'Moderation Rights: Campus admins may review, approve, reject, or remove listings that violate campus guidelines.'
    ]
  }
};

export default function CampusInfoModal({ topic, onClose }) {
  const closeBtnRef = useRef(null);
  const content = topic ? INFO_CONTENT[topic] : null;

  useEffect(() => {
    if (!content) return;
    const prevOverflow = document.body.style.overflow;
    const opener = document.activeElement;
    document.body.style.overflow = 'hidden';
    const timer = setTimeout(() => closeBtnRef.current?.focus(), 10);

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (onClose) onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
      if (opener && typeof opener.focus === 'function') {
        setTimeout(() => opener.focus(), 0);
      }
    };
  }, [content, onClose]);

  if (!content) return null;

  return (
    <div
      className="unimart-info-modal-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && onClose) onClose();
      }}
    >
      <div
        className="unimart-info-modal-box"
        style={{ maxWidth: '520px' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="campus-info-modal-title"
      >
        <div className="d-flex align-items-start justify-content-between gap-2 pb-3 mb-3 border-bottom">
          <div className="d-flex align-items-center gap-2">
            <span className="material-symbols-outlined" style={{ fontSize: '22px', color: 'var(--unimart-maroon)' }}>
              {content.icon}
            </span>
            <h2 id="campus-info-modal-title" className="h5 fw-bold mb-0">
              {content.title}
            </h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="unimart-close-btn flex-shrink-0"
            onClick={onClose}
            aria-label="Close information dialog"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
          </button>
        </div>

        <p className="text-muted small mb-3">{content.intro}</p>

        <ul className="d-flex flex-column gap-2 ps-3 mb-4 small" style={{ lineHeight: 1.55 }}>
          {content.points.map((pt, i) => (
            <li key={i}>{pt}</li>
          ))}
        </ul>

        <div className="d-flex justify-content-end pt-2 border-top">
          <button
            type="button"
            className="unimart-sell-btn py-2 px-4"
            style={{ fontSize: '0.84rem' }}
            onClick={onClose}
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}
