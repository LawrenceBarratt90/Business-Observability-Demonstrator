export const normalizePrimaryTagValue = (value: string) =>
  String(value || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/(.+?)(journey)$/i, '$1_$2')
    .replace(/_+/g, '_')
    .toLowerCase();

export const canonicalJourneyPrimaryTag = (value: string) => {
  const normalized = normalizePrimaryTagValue(value);
  if (!normalized) return '';

  if (/^[a-z0-9]+$/.test(normalized) && !normalized.includes('_')) {
    const expanded = normalized
      .replace(
        /(.+?)(journey|approval|management|booking|checkout|payment|onboarding|registration|request|application|tracking|discovery|engagement|purchase|claims|claim|reporting|filing|operations|optimization|detection|response|monitoring|planning|distribution|scheduling|retention|transfer|opening|processing|submission|dispatch|support|configuration)$/i,
        '$1_$2',
      )
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (expanded) return expanded;
  }

  return normalized;
};
