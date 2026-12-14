    /* 首屏主题引导：先定 data-theme，避免白闪 */
    (function () {
      var mode = 'system';
      try {
        var saved = JSON.parse(localStorage.getItem('shiguang-xieying.settings.v1') || '{}');
        if (saved && typeof saved.theme === 'string') mode = saved.theme;
      } catch (e) { /* 本地存储不可用则跟随系统 */ }
      var dark = mode === 'dark' || (mode !== 'light' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.setAttribute('data-theme-mode', mode);
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    })();
