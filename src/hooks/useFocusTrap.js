import { useEffect } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ');

const ACTIVE_TRAP_STACK = [];

function isElementVisible(el) {
  if (!el) return false;
  if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
  return !el.hasAttribute('hidden') && getComputedStyle(el).visibility !== 'hidden';
}

export function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

/**
 * Traps Tab/Shift+Tab inside an open dialog and restores focus to the trigger when closed.
 * Supports nested dialogs cleanly via a module-level LIFO stack.
 */
export function useFocusTrap(isActive, containerRef, options = {}) {
  const { restoreFocus = true, initialFocusRef = null } = options;

  useEffect(() => {
    const container = containerRef?.current;
    if (!isActive || !container) return;

    const trapId = Symbol('focus-trap');
    ACTIVE_TRAP_STACK.push(trapId);

    const previouslyFocused = document.activeElement;
    if (!container.hasAttribute('tabindex')) {
      container.setAttribute('tabindex', '-1');
    }

    const focusTimer = setTimeout(() => {
      if (initialFocusRef?.current && container.contains(initialFocusRef.current)) {
        initialFocusRef.current.focus();
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        if (!container.contains(document.activeElement)) {
          focusables[0].focus();
        }
      } else {
        container.focus();
      }
    }, 15);

    const handleKeyDown = (e) => {
      if (e.key !== 'Tab') return;
      if (ACTIVE_TRAP_STACK[ACTIVE_TRAP_STACK.length - 1] !== trapId) return;

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const activeEl = document.activeElement;

      if (e.shiftKey) {
        if (activeEl === first || !container.contains(activeEl)) {
          e.preventDefault();
          last.focus();
        }
      } else if (activeEl === last || !container.contains(activeEl)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown, true);
      const idx = ACTIVE_TRAP_STACK.lastIndexOf(trapId);
      if (idx !== -1) ACTIVE_TRAP_STACK.splice(idx, 1);

      if (restoreFocus && previouslyFocused && typeof previouslyFocused.focus === 'function') {
        setTimeout(() => {
          if (document.contains(previouslyFocused)) {
            previouslyFocused.focus();
          }
        }, 0);
      }
    };
  }, [isActive, containerRef, restoreFocus, initialFocusRef]);
}
