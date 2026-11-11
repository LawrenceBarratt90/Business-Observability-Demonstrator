export function normalizeDtEnvironmentUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) return '';

  try {
    const parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    parsed.hostname = parsed.hostname.replace('.apps.', '.');
    parsed.pathname = '';
    parsed.search = '';
    parsed.hash = '';
    return `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, '');
  } catch {
    return input
      .replace(/\/+$/, '')
      .replace('.apps.', '.')
      .replace(/\/ui\/apps(?:\/.*)?$/i, '');
  }
}
