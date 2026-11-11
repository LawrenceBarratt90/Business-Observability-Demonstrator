export const runtimeConfig = {
  featureFlags: {
    errorInjectionEnabled: false,
    slowResponsesEnabled: true,
    circuitBreakerEnabled: false,
    rateLimitingEnabled: false,
    cacheEnabled: true
  },
  ollamaMode: 'full'
};

export function setFeatureFlags(flags) {
  runtimeConfig.featureFlags = flags;
}

export function setOllamaMode(mode) {
  runtimeConfig.ollamaMode = String(mode || 'full').toLowerCase();
}