// Magpie serves _magpie/bridge.js only alongside the installed bootstrap.
// After navigating to the page service, the same frame can still ask the
// window for its declared reads, options and theme via the page protocol.
(() => {
  let nextId = 0;
  const pending = new Map();
  const themes = [];
  const visibility = [];

  function call(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Magpie did not respond'));
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      parent.postMessage({ magpie: 1, id, method, params }, '*');
    });
  }

  function applyTheme(theme) {
    const root = document.documentElement;
    root.lang = theme.lang || 'en';
    root.style.colorScheme = theme.dark ? 'dark' : 'light';
    for (const [name, value] of Object.entries(theme.tokens || {})) {
      root.style.setProperty('--magpie-' + name, value);
    }
    return theme;
  }

  addEventListener('message', ({ source, data }) => {
    if (source !== parent || data?.magpie !== 1 || data.method) return;
    if (data.event === 'theme') {
      const theme = applyTheme(data.data);
      for (const callback of themes) callback(theme);
    } else if (data.event === 'visibility') {
      for (const callback of visibility) callback(data.data.visible);
    } else {
      const request = pending.get(data.id);
      if (!request) return;
      clearTimeout(request.timer);
      pending.delete(data.id);
      if (data.error) request.reject(new Error(data.error));
      else request.resolve(data.result);
    }
  });

  globalThis.magpie = {
    ready: call('hello').then(applyTheme),
    onTheme: callback => themes.push(callback),
    onVisibility: callback => visibility.push(callback),
    read: name => call('read', { name }),
    options: {
      get: () => call('options.get'),
      set: options => call('options.set', { options }),
    },
  };
})();
