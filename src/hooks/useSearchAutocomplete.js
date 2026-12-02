import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import {
  buildSearchSuggestions,
  getRecentSearches,
  saveRecentSearch,
  clearRecentSearches
} from '../lib/listingUtils.js';

export function useSearchAutocomplete({
  searchQuery = '',
  setSearchQuery,
  visibleListings = [],
  onSelectCategory,
  onSelectProduct,
  onSearchSubmit
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [recentSearches, setRecentSearches] = useState(() => getRecentSearches());
  const containerRef = useRef(null);

  const suggestions = useMemo(
    () =>
      buildSearchSuggestions({
        query: searchQuery,
        visibleListings,
        recentSearches
      }),
    [searchQuery, visibleListings, recentSearches]
  );

  const flatItems = useMemo(() => {
    const trimmed = (searchQuery || '').trim();
    if (!trimmed) {
      return suggestions.recent.map((term) => ({ type: 'recent', value: term }));
    }
    return [
      ...suggestions.categories.map((cat) => ({ type: 'category', value: cat })),
      ...suggestions.products.map((item) => ({ type: 'product', value: item }))
    ];
  }, [searchQuery, suggestions]);

  useEffect(() => {
    function handleClickOutside(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setIsOpen(false);
        setActiveIndex(-1);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const commitRecent = useCallback((term) => {
    const updated = saveRecentSearch(term);
    setRecentSearches(updated);
  }, []);

  const handleClearRecent = useCallback(() => {
    setRecentSearches(clearRecentSearches());
    setActiveIndex(-1);
  }, []);

  const triggerSelectProduct = useCallback(
    (item) => {
      if (!item) return;
      commitRecent(searchQuery.trim() || item.title);
      setIsOpen(false);
      setActiveIndex(-1);
      if (onSelectProduct) onSelectProduct(item);
    },
    [commitRecent, searchQuery, onSelectProduct]
  );

  const triggerSelectCategory = useCallback(
    (catId) => {
      setIsOpen(false);
      setActiveIndex(-1);
      if (setSearchQuery) setSearchQuery('');
      if (onSelectCategory) onSelectCategory(catId);
      if (onSearchSubmit) onSearchSubmit('');
    },
    [setSearchQuery, onSelectCategory, onSearchSubmit]
  );

  const triggerSelectRecent = useCallback(
    (term) => {
      if (setSearchQuery) setSearchQuery(term);
      commitRecent(term);
      setIsOpen(false);
      setActiveIndex(-1);
      if (onSearchSubmit) onSearchSubmit(term);
    },
    [setSearchQuery, commitRecent, onSearchSubmit]
  );

  const handleSubmit = useCallback(
    (e) => {
      if (e) e.preventDefault();
      if (isOpen && activeIndex >= 0 && flatItems[activeIndex]) {
        const chosen = flatItems[activeIndex];
        if (chosen.type === 'product') {
          triggerSelectProduct(chosen.value);
          return;
        }
        if (chosen.type === 'category') {
          triggerSelectCategory(chosen.value.id);
          return;
        }
        if (chosen.type === 'recent') {
          triggerSelectRecent(chosen.value);
          return;
        }
      }

      if (searchQuery && searchQuery.trim()) {
        commitRecent(searchQuery);
      }
      setIsOpen(false);
      setActiveIndex(-1);
      if (onSearchSubmit) onSearchSubmit(searchQuery);
    },
    [
      isOpen,
      activeIndex,
      flatItems,
      searchQuery,
      commitRecent,
      onSearchSubmit,
      triggerSelectProduct,
      triggerSelectCategory,
      triggerSelectRecent
    ]
  );

  const handleInputChange = useCallback(
    (value) => {
      if (setSearchQuery) setSearchQuery(value);
      setIsOpen(true);
      setActiveIndex(-1);
    },
    [setSearchQuery]
  );

  const handleInputKeyDown = useCallback(
    (e) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
        setActiveIndex(-1);
        return;
      }
      if (e.key === 'ArrowDown') {
        if (!isOpen) setIsOpen(true);
        if (flatItems.length > 0) {
          e.preventDefault();
          setActiveIndex((prev) => (prev + 1) % flatItems.length);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        if (isOpen && flatItems.length > 0) {
          e.preventDefault();
          setActiveIndex((prev) => (prev <= 0 ? flatItems.length - 1 : prev - 1));
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        handleSubmit();
      }
    },
    [isOpen, flatItems.length, handleSubmit]
  );

  return {
    containerRef,
    isOpen,
    setIsOpen,
    activeIndex,
    suggestions,
    recentSearches,
    handleInputChange,
    handleInputKeyDown,
    handleSubmit,
    triggerSelectProduct,
    triggerSelectCategory,
    triggerSelectRecent,
    handleClearRecent
  };
}
