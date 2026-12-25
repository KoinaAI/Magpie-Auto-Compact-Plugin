((root) => {
  const defaults = Object.freeze({
    match: 'https://free.pirten.com',
    providerRules: [{ match: 'https://free.pirten.com', modelPrefix: 'pirten/' }],
    autoCompact: true,
    turnLimit: 78,
    tokenLimit: 180000,
    modelItemLimit: 0,
    historyRecovery: true,
    rotateIds: false,
    fallbackTrim: true,
    transportModels: [],
    signalTokens: 1000000000,
    stateDirectory: '',
  });

  function safeInteger(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < minimum || (maximum && number > maximum)) return fallback;
    return number;
  }

  function modelNames(value) {
    const names = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\r\n,]+/) : [];
    return [...new Set(names.map(name => typeof name === 'string' ? name.trim() : '').filter(Boolean))];
  }

  // Match the origin syntax supported by the gateway's URL-less JS runtime.
  function apiOrigin(value) {
    const parts = /^(https?):\/\/(\[[\da-f:]+\]|[a-z\d.-]+)(?::(\d{1,5}))?(?:\/[^?#\\\s]*)?$/i.exec(value);
    if (!parts || Number(parts[3]) === 0) return;
    try {
      const url = new URL(value);
      if (url.hostname === parts[2].toLowerCase()) return url.origin;
    } catch { return; }
  }

  function providerRules(value, source) {
    let rules = value;
    if (!Array.isArray(value)) {
      rules = source.match == null && source.modelPrefix == null ? defaults.providerRules :
        [{ match: source.match ?? defaults.match, modelPrefix: source.modelPrefix }];
    }
    // Keep the first slot even when invalid. Dropping it could change the
    // endpoint used for login when saving an unrelated setting.
    if (!rules.length) rules = [{}];
    return rules.map(rule => ({
      match: typeof rule?.match === 'string' ? rule.match.trim() : '',
      modelPrefix: typeof rule?.modelPrefix === 'string' ? rule.modelPrefix.trim() : '',
    }));
  }

  function normalize(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const rules = providerRules(source.providerRules, source);
    return {
      ...source,
      match: rules[0].match,
      providerRules: rules,
      autoCompact: source.autoCompact !== false,
      turnLimit: safeInteger(source.turnLimit ?? source.turnThreshold, 78, 80, defaults.turnLimit),
      tokenLimit: safeInteger(source.tokenLimit ?? source.tokenThreshold, 180000, 200000, defaults.tokenLimit),
      modelItemLimit: safeInteger(source.modelItemLimit, 0, 100000, defaults.modelItemLimit),
      historyRecovery: source.historyRecovery !== false,
      rotateIds: source.rotateIds === true,
      fallbackTrim: source.fallbackTrim !== false,
      transportModels: modelNames(source.transportModels),
      signalTokens: safeInteger(source.signalTokens, 1, 0, defaults.signalTokens),
      stateDirectory: typeof source.stateDirectory === 'string' ? source.stateDirectory.trim() : '',
    };
  }

  root.PirtenPageConfig = Object.freeze({ defaults, modelNames, apiOrigin, normalize });
})(globalThis);
