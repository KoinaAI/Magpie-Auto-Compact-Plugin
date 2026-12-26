((root) => {
  const defaults = Object.freeze({
    providerRules: [],
    autoCompact: true,
    turnLimitEnabled: true,
    turnLimit: 78,
    tokenLimitEnabled: true,
    tokenLimit: 180000,
    modelItemLimit: 0,
    historyRecovery: true,
    rotateIds: false,
    syncHeaders: false,
    fallbackTrim: true,
    signalTokens: 1000000,
    stateDirectory: '',
  });

  function modelNames(value) {
    const names = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\r\n,]+/) : [];
    return [...new Set(names.map(name => typeof name === 'string' ? name.trim() : '').filter(Boolean))];
  }

  function transportId(options) {
    if (['magpie-auto-compact', 'pirten-compact'].includes(options.transportProvider)) return options.transportProvider;
    // A saved rule can outlive a temporarily cleared model list.
    for (const rule of options.providerRules) {
      if (rule?.match === 'magpie-auto-compact' || rule?.match === 'magpie-auto-compact-plugin') return 'magpie-auto-compact';
      if (rule?.match === 'pirten-compact' || rule?.match === 'pirten-compact-plugin') return 'pirten-compact';
    }
    return modelNames(options.transportModels).length ? 'pirten-compact' : 'magpie-auto-compact';
  }

  function transportURL(value) {
    if (!/^(https?):\/\/(\[[\da-f:]+\]|[a-z\d.-]+)(?::(\d{1,5}))?(?:\/[^?#\\\s]*)?$/i.test(value)) return false;
    try {
      const url = new URL(value);
      const host = value.split('://')[1].split('/')[0].replace(/:\d+$/, '').toLowerCase();
      return url.hostname === host && url.port !== '0' &&
        (url.protocol === 'https:' || host === '127.0.0.1' || host === '[::1]');
    } catch { return false; }
  }

  function normalize(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const options = { ...source };
    // Keep disabled, unknown and legacy entries intact, including their order.
    // A URL in the first slot may still be used for a legacy transport login.
    if (!Array.isArray(source.providerRules)) {
      const legacy = !Object.hasOwn(source, 'providerRules') && [
        'match', 'modelPrefix', 'turnLimit', 'turnThreshold', 'tokenLimit', 'tokenThreshold', 'modelItemLimit',
        'autoCompact', 'fallbackTrim', 'rotateIds', 'historyRecovery', 'signalTokens', 'transportModels', 'stateDirectory',
      ].some(key => Object.hasOwn(source, key));
      options.providerRules = legacy ? [{
        match: source.match ?? 'https://free.pirten.com', modelPrefix: source.modelPrefix ?? '',
      }] : [];
    }
    return options;
  }

  function providerId(rule) {
    const match = typeof rule?.match === 'string' ? rule.match.trim() : '';
    if (!match.includes('://')) return match;
    const prefix = typeof rule.modelPrefix === 'string' ? rule.modelPrefix.trim() : '';
    if (prefix) return prefix.split('/')[0];
    try { return new URL(match).origin === 'https://free.pirten.com' ? 'pirten' : ''; }
    catch { return ''; }
  }

  function positive(value, fallback) {
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }

  function policy(options, entry, dedicated = false) {
    const source = { ...options, ...entry };
    return {
      enabled: Boolean(entry) && entry.enabled !== false,
      autoCompact: source.autoCompact !== false,
      turnLimitEnabled: source.turnLimitEnabled !== false,
      turnLimit: positive(entry?.turnLimit ?? entry?.turnThreshold ?? options.turnLimit ?? options.turnThreshold, defaults.turnLimit),
      tokenLimitEnabled: source.tokenLimitEnabled !== false,
      tokenLimit: positive(entry?.tokenLimit ?? entry?.tokenThreshold ?? options.tokenLimit ?? options.tokenThreshold, defaults.tokenLimit),
      modelItemLimit: source.modelItemLimit <= 100000 ? positive(source.modelItemLimit, 0) : 0,
      historyRecovery: source.historyRecovery !== false,
      rotateIds: source.rotateIds === true,
      syncHeaders: source.rotateIds === true && (dedicated ? entry?.syncHeaders !== false : entry?.syncHeaders === true),
      fallbackTrim: source.fallbackTrim !== false,
      signalTokens: positive(source.signalTokens, defaults.signalTokens),
    };
  }

  function activeProviders(providers, listed) {
    if (!Array.isArray(providers) || !Array.isArray(listed) || listed.some(id => typeof id !== 'string')) {
      throw new Error('Invalid provider list');
    }
    const ids = new Set(listed);
    return providers.filter(provider => typeof provider?.id === 'string' && provider.id &&
      provider.enabled !== false && provider.off !== true && provider.on !== false && ids.delete(provider.id));
  }

  root.AutoCompactConfig = Object.freeze({ defaults, modelNames, transportId, transportURL, normalize, providerId, policy, activeProviders });
})(globalThis);
