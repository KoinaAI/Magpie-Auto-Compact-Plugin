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

  function providerRules(value, source) {
    const rules = Array.isArray(value) ? value : [{
      match: source.match,
      modelPrefix: source.modelPrefix,
    }];
    return rules.map(rule => ({
      match: typeof rule?.match === 'string' ? rule.match.trim() : '',
      modelPrefix: typeof rule?.modelPrefix === 'string' ? rule.modelPrefix.trim() : '',
    })).filter(rule => rule.match);
  }

  function normalize(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const rules = providerRules(source.providerRules, source);
    const match = rules[0]?.match || (typeof source.match === 'string' && source.match.trim()) || defaults.match;
    return {
      ...source,
      match,
      providerRules: rules.length ? rules : defaults.providerRules.map(rule => ({ ...rule })),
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

  root.PirtenPageConfig = Object.freeze({ defaults, modelNames, normalize });
})(globalThis);
