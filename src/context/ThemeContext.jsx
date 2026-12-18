import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { ThemeContext } from './themeContextState.js';

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(() => {
    try {
      if (typeof window !== 'undefined' && window.location.search) {
        const t = new URLSearchParams(window.location.search).get('theme');
        if (t === 'dark' || t === 'light') return t;
      }
    } catch {
      // Ignore invalid URLSearchParams in constrained contexts
    }

    try {
      const savedTheme = localStorage.getItem('unimart-theme');
      if (savedTheme === 'dark' || savedTheme === 'light') {
        return savedTheme;
      }
    } catch {
      // In private browsing or sandboxed iframes, localStorage may throw
    }

    return 'light';
  });

  useEffect(() => {
    try {
      document.documentElement.setAttribute('data-theme', theme);
      document.documentElement.setAttribute('data-bs-theme', theme);
    } catch {
      // Ignore DOM attribute failures cleanly
    }

    try {
      localStorage.setItem('unimart-theme', theme);
    } catch {
      // Ignore storage access errors in private/incognito windows
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prevTheme) => (prevTheme === 'light' ? 'dark' : 'light'));
  }, []);

  const value = useMemo(
    () => ({ theme, toggleTheme, isDark: theme === 'dark' }),
    [theme, toggleTheme]
  );

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
}
