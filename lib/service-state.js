import { existsSync, readFileSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { runtimeStatePath } from './runtime-state.js';

const STATE_SCHEMA_VERSION = 1;

export function getServiceStateFilePath(projectRootDir) {
  return runtimeStatePath(projectRootDir, '.service-state.json');
}

export function loadServiceState(filePath, logger = console) {
  try {
    if (!existsSync(filePath)) {
      return { activeServices: {}, dormantServices: {} };
    }

    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return {
      activeServices: parsed.activeServices && typeof parsed.activeServices === 'object' ? parsed.activeServices : {},
      dormantServices: parsed.dormantServices && typeof parsed.dormantServices === 'object' ? parsed.dormantServices : {},
      savedAt: parsed.savedAt || null,
      schemaVersion: parsed.schemaVersion || 0,
    };
  } catch (error) {
    logger.warn(`[service-state] Failed to load ${filePath}: ${error.message}`);
    return { activeServices: {}, dormantServices: {} };
  }
}

export async function persistServiceStateAtomic(filePath, state) {
  const tmpPath = `${filePath}.tmp`;
  const payload = {
    schemaVersion: STATE_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    activeServices: state.activeServices || {},
    dormantServices: state.dormantServices || {},
  };

  await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
  await fs.rename(tmpPath, filePath);
}
