(function () {
  try {
    var t = null;
    if (window.location.search) {
      var params = new URLSearchParams(window.location.search);
      t = params.get('theme');
    }
    if (!t) {
      t = localStorage.getItem('unimart-theme');
    }
    if (t === 'dark' || t === 'light') {
      document.documentElement.setAttribute('data-theme', t);
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
})();
