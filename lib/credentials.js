import { existsSync, readFileSync } from 'fs';
import fs from 'fs/promises';

export function createDtCredentialsStore() {
  return {
    environmentUrl: null,
    apiToken: null,
    otelToken: null,
    configuredAt: null,
    configuredBy: 'none', // 'ui', 'env', 'terminal', 'api'
  };
}

export function loadDtCredentialsFromFile(filePath, dtCredentials, logger = console) {
  try {
    if (!existsSync(filePath)) return false;
    const saved = JSON.parse(readFileSync(filePath, 'utf-8'));
    dtCredentials.environmentUrl = saved.environmentUrl || null;
    dtCredentials.apiToken = saved.apiToken || null;
    dtCredentials.otelToken = saved.otelToken || null;
    dtCredentials.configuredAt = saved.configuredAt || null;
    dtCredentials.configuredBy = saved.configuredBy || 'ui';
    logger.log(`[DT Credentials] Loaded from file: ${dtCredentials.environmentUrl}`);
    return true;
  } catch (error) {
    logger.warn('[DT Credentials] Could not load saved credentials:', error.message);
    return false;
  }
}

export function applyEnvCredentialOverrides(dtCredentials, env = process.env) {
  if (env.DT_ENVIRONMENT || env.DYNATRACE_URL) {
    dtCredentials.environmentUrl = env.DT_ENVIRONMENT || env.DYNATRACE_URL;
    dtCredentials.configuredBy = 'env';
  }

  if (env.DT_API_TOKEN) {
    dtCredentials.apiToken = env.DT_API_TOKEN;
    dtCredentials.configuredBy = 'env';
  } else if (!dtCredentials.apiToken && env.DT_PLATFORM_TOKEN) {
    dtCredentials.apiToken = env.DT_PLATFORM_TOKEN;
    dtCredentials.configuredBy = 'env';
  }
}

export function getDtCredentialStatus(dtCredentials) {
  return {
    environmentUrlSet: !!dtCredentials.environmentUrl,
    apiTokenSet: !!dtCredentials.apiToken,
    configuredBy: dtCredentials.configuredBy,
    source: dtCredentials.configuredBy === 'env'
      ? 'Environment Variables'
      : dtCredentials.configuredBy === 'ui'
        ? 'Saved File (.dt-credentials.json)'
        : 'Not Configured',
    ready: !!dtCredentials.environmentUrl && !!dtCredentials.apiToken,
  };
}

export async function persistDtCredentialsToFile(filePath, dtCredentials) {
  const payload = {
    environmentUrl: dtCredentials.environmentUrl,
    apiToken: dtCredentials.apiToken,
    otelToken: dtCredentials.otelToken || null,
    configuredAt: dtCredentials.configuredAt,
    configuredBy: dtCredentials.configuredBy,
  };

  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
  await fs.rename(tmpPath, filePath);
}

export async function clearDtCredentialsFile(filePath, dtCredentials) {
  dtCredentials.environmentUrl = null;
  dtCredentials.apiToken = null;
  dtCredentials.otelToken = null;
  dtCredentials.configuredAt = null;
  dtCredentials.configuredBy = 'none';
  try {
    await fs.unlink(filePath);
  } catch {
    // Ignore if file does not exist.
  }
}

export function getMaskedToken(token) {
  if (!token || token.length < 10) return null;
  return `${token.substring(0, 6)}...${token.slice(-4)}`;
}
