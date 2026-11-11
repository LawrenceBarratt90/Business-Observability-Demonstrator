export function normalizeServiceIdentifier(value) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
}

export function normalizeJourneyIdentifier(journeyType) {
  const normalized = normalizeServiceIdentifier(journeyType);
  return normalized || 'unknownjourney';
}

export function buildInternalServiceName(baseServiceName, companyName, journeyType) {
  return `${normalizeServiceIdentifier(baseServiceName)}-${normalizeServiceIdentifier(companyName)}-${normalizeJourneyIdentifier(journeyType)}`;
}

export function getRunningInventoryServices(inventory) {
  if (!Array.isArray(inventory?.services)) return null;
  return inventory.services.filter(service => service.running === true || service.status === 'running' ||
    (service.running === undefined && service.status === undefined));
}
