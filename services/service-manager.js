import { spawn, execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import http from 'http';
import portManager from './port-manager.js';
import { propagateMetadata } from '../middleware/dynatrace-metadata.js';
import {
  normalizeServiceIdentifier,
  normalizeJourneyIdentifier,
  buildInternalServiceName
} from '../lib/normalizers.js';
import {
  getServiceStateFilePath,
  loadServiceState,
  persistServiceStateAtomic,
} from '../lib/service-state.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const journeyLogger = process.env.BIZOBS_VERBOSE_JOURNEY_LOGS === 'true' ? console : { log() {} };

// Track running child services and their context
const childServices = {};
const childServiceMeta = {};
// Guards concurrent starts of the same internal service key.
const serviceStartupPromises = {};
// Serializes the entire check-existing/decide/spawn sequence per service key.
// Without this, two near-simultaneous calls for the same key (e.g. LoadRunner
// firing the next iteration while the previous instance is mid-restart) can
// both observe "not running" before either registers a startup promise,
// each spawning its own child process — leaving an untracked duplicate/orphan
// once the two spawns' metadata overwrite each other.
const serviceKeyLocks = {};

function withServiceKeyLock(key, fn) {
  const prior = serviceKeyLocks[key] || Promise.resolve();
  const run = prior.then(fn, fn);
  serviceKeyLocks[key] = run.catch(() => {});
  return run;
}

// Dormant services: stopped services whose metadata is preserved for quick restart
// Key = internalServiceName, Value = { ...meta, stoppedAt, previousPort }
const dormantServices = {};
const MAX_DORMANT_SERVICES = Math.max(20, parseInt(process.env.MAX_DORMANT_SERVICES || '250', 10));
const idleDormantRaw = Number.parseInt(process.env.SERVICE_IDLE_DORMANT_MS || '0', 10);
const SERVICE_IDLE_DORMANT_MS = Number.isFinite(idleDormantRaw) && idleDormantRaw > 0
  ? Math.max(60000, idleDormantRaw)
  : 0;
const SERVICE_STATE_FILE = getServiceStateFilePath(path.join(__dirname, '..'));
let persistStateTimer = null;
let persistStateQueue = Promise.resolve();
const idleStopInProgress = new Set();

if (SERVICE_IDLE_DORMANT_MS > 0) {
  console.log(`[service-manager] Idle dormancy enabled after ${Math.floor(SERVICE_IDLE_DORMANT_MS / 1000)}s of no traffic`);
} else {
  console.log('[service-manager] Idle dormancy disabled; services stay running until explicitly stopped');
}

function buildServiceStateSnapshot() {
  const activeServices = {};
  for (const [serviceName, meta] of Object.entries(childServiceMeta)) {
    activeServices[serviceName] = {
      ...meta,
      pid: childServices[serviceName]?.pid || null,
      running: Boolean(childServices[serviceName] && !childServices[serviceName].killed && childServices[serviceName].exitCode === null),
    };
  }

  return {
    activeServices,
    dormantServices: { ...dormantServices },
  };
}

function queuePersistServiceState() {
  if (persistStateTimer) {
    clearTimeout(persistStateTimer);
  }

  persistStateTimer = setTimeout(() => {
    const snapshot = buildServiceStateSnapshot();
    persistStateQueue = persistStateQueue
      .then(() => persistServiceStateAtomic(SERVICE_STATE_FILE, snapshot))
      .catch((error) => {
        console.warn(`[service-state] Persist failed: ${error.message}`);
      });
  }, 50);
}

// Companies that were active when the server last stopped — used for startup restoration.
const startupRestoreList = [];

function restoreServiceStateFromDisk() {
  const restored = loadServiceState(SERVICE_STATE_FILE);
  const restoredDormant = restored.dormantServices || {};
  const restoredActive = restored.activeServices || {};

  for (const [serviceName, meta] of Object.entries(restoredDormant)) {
    dormantServices[serviceName] = meta;
  }

  // Capture unique company/journey entries for startup restoration.
  const seen = new Set();
  for (const meta of Object.values(restoredActive)) {
    const key = `${meta.companyName}::${meta.journeyType}`;
    if (meta.companyName && meta.journeyType && !seen.has(key)) {
      seen.add(key);
      startupRestoreList.push({
        companyName: meta.companyName,
        journeyType: meta.journeyType,
        domain: meta.domain || '',
        industryType: meta.industryType || '',
      });
    }
  }

  // Previously-active services are NOT moved to dormant.
  // Startup restoration re-launches them; only the user can make services dormant.

  const restoredCount = Object.keys(restoredDormant).length + Object.keys(restoredActive).length;
  if (restoredCount > 0) {
    pruneDormantServices();
    console.log(`[service-state] Restored ${restoredCount} service record(s) from .service-state.json`);
    if (startupRestoreList.length > 0) {
      console.log(`[service-state] ${startupRestoreList.length} company/journey(s) queued for startup restoration: ${startupRestoreList.map(e => e.companyName).join(', ')}`);
    }
  }
}

export function getStartupRestoreList() {
  return [...startupRestoreList];
}

function pruneDormantServices() {
  const entries = Object.entries(dormantServices);
  if (entries.length <= MAX_DORMANT_SERVICES) return;

  entries
    .sort((a, b) => {
      const aTs = Date.parse(a[1]?.stoppedAt || a[1]?.startTime || 0) || 0;
      const bTs = Date.parse(b[1]?.stoppedAt || b[1]?.startTime || 0) || 0;
      return aTs - bTs;
    })
    .slice(0, entries.length - MAX_DORMANT_SERVICES)
    .forEach(([serviceName]) => delete dormantServices[serviceName]);
}

function moveServiceToDormant(serviceName, meta) {
  if (!meta) return;
  dormantServices[serviceName] = {
    ...meta,
    previousPort: meta.port,
    stoppedAt: new Date().toISOString()
  };
  pruneDormantServices();
  queuePersistServiceState();
}

restoreServiceStateFromDisk();

// Per-company stop flag — prevents ensureServiceRunning from recreating services
// during a company-level stop operation (cleared after 30s)
const stoppedCompanies = new Set();


/**
 * Block service creation for a specific company (temporary, auto-clears after 30s)
 */
export function blockCompany(companyName) {
  stoppedCompanies.add(companyName);
  console.log(`[service-manager] ⛔ Blocked service creation for company: ${companyName}`);
  setTimeout(() => {
    stoppedCompanies.delete(companyName);
    console.log(`[service-manager] ✅ Unblocked service creation for company: ${companyName}`);
  }, 30000);
}

/**
 * Unblock service creation for a specific company
 */
export function unblockCompany(companyName) {
  stoppedCompanies.delete(companyName);
}

// Enhanced metrics tracking per service
const serviceMetrics = {
  // serviceName: { requests: 0, lastRequest: null, startTime: Date.now(), errors: 0, lastHealth: 'unknown' }
};

/**
 * Kill orphaned service processes from previous server sessions.
 * These zombie processes hold ports in the 8081-8120 range and prevent
 * new services from starting (port exhaustion).
 * Called on server startup to ensure a clean port range.
 */
export function cleanupOrphanedServiceProcesses() {
  const myPid = process.pid;
  console.log(`🧹 [service-manager] Cleaning up orphaned service processes (server PID: ${myPid})...`);
  
  try {
    // Find all node processes running .dynamic-runners wrapper scripts
    // These are child service processes; only keep ones parented by THIS server
    const psOutput = execSync(
      `ps -eo pid,ppid,args --no-headers 2>/dev/null || true`,
      { encoding: 'utf-8', timeout: 5000 }
    );
    
    const myChildren = new Set();
    const orphanPids = [];
    
    for (const line of psOutput.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) continue;
      
      const [, pidStr, ppidStr, args] = match;
      const pid = parseInt(pidStr);
      const ppid = parseInt(ppidStr);
      
      // Skip self
      if (pid === myPid) continue;
      
      // Track our own children
      if (ppid === myPid) {
        myChildren.add(pid);
        continue;
      }
      
      // Match only this application's Node/Python journey workers.
      const isServiceProcess = (
        args.includes('.dynamic-runners') ||
        args.includes('dynamic-step-service.js') || args.includes('dynamic-step-service.cjs') ||
        args.includes('service-runner.js') || args.includes('service-runner.cjs') ||
        args.includes('runtime/dynamic-step-service') ||
        args.includes('uvicorn langgraph_step_service:app') ||
        /^(node\s+.*)?[A-Z][a-zA-Z]+Service\s*$/.test(args.trim()) ||
        /^[A-Z][a-zA-Z]+Service$/.test(args.trim()) ||
        /^[a-z][a-z0-9]*service(?:-[a-z0-9]+)+(?:\s|$)/.test(args.trim())
      );
      
      if (isServiceProcess && ppid !== myPid) {
        orphanPids.push({ pid, args: args.trim().substring(0, 60) });
      }
    }
    
    if (orphanPids.length === 0) {
      console.log(`✅ [service-manager] No orphaned service processes found`);
      return 0;
    }
    
    console.log(`⚠️ [service-manager] Found ${orphanPids.length} orphaned service processes, killing them...`);
    let killed = 0;
    
    for (const { pid, args } of orphanPids) {
      try {
        process.kill(pid, 'SIGTERM');
        killed++;
        console.log(`  🔪 Killed orphan PID ${pid}: ${args}`);
      } catch (e) {
        // Process already dead or permission denied
        if (e.code !== 'ESRCH') {
          console.warn(`  ⚠️ Failed to kill PID ${pid}: ${e.message}`);
        }
      }
    }
    
    console.log(`🧹 [service-manager] Cleaned up ${killed}/${orphanPids.length} orphaned processes`);
    return killed;
    
  } catch (error) {
    console.error(`⚠️ [service-manager] Orphan cleanup failed: ${error.message}`);
    return 0;
  }
}

// Check if a service port is ready to accept connections
export async function isServiceReady(port, timeout = 5000, expectedExecutionEngine = null) {
  return new Promise((resolve) => {
    const start = Date.now();
    
    function checkPort() {
      const req = http.request({
        hostname: '127.0.0.1',
        port: port,
        path: '/health',
        method: 'GET',
        timeout: 1000
      }, (res) => {
        if (!expectedExecutionEngine) {
          resolve(res.statusCode >= 200 && res.statusCode < 300);
          res.resume();
          return;
        }

        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try {
            const payload = JSON.parse(body);
            if (res.statusCode >= 200 && res.statusCode < 300 && payload.executionEngine === expectedExecutionEngine) {
              resolve(true);
              return;
            }
          } catch {}
          if (Date.now() - start < timeout) {
            setTimeout(checkPort, 200);
          } else {
            resolve(false);
          }
        });
      });
      
      req.on('error', () => {
        if (Date.now() - start < timeout) {
          setTimeout(checkPort, 200);
        } else {
          resolve(false);
        }
      });
      
      req.on('timeout', () => {
        req.destroy();
        if (Date.now() - start < timeout) {
          setTimeout(checkPort, 200);
        } else {
          resolve(false);
        }
      });
      
      req.end();
    }
    
    checkPort();
  });
}

// Convert step name to service format with enhanced dynamic generation
export function getServiceNameFromStep(stepName, context = {}) {
  if (!stepName) return null;

  // An "_AgenticAI" suffix marks an already-finalized agentic service name. Strip it before
  // any of the cleanup/rebuild logic below (which doesn't know about this suffix and would
  // otherwise treat the name as "not already a proper service name", fall into the
  // category-based rebuild branch, and corrupt it — e.g. appending a second category suffix
  // or dropping the literal underscore), then re-append it untouched at the end.
  const agenticSuffixMatch = /_AgenticAI$/i.test(String(stepName));
  if (agenticSuffixMatch) {
    const withoutSuffix = String(stepName).replace(/_AgenticAI$/i, '');
    return `${getServiceNameFromStep(withoutSuffix, context)}_AgenticAI`;
  }

  const normalizedInput = normalizeServiceIdentifier(stepName);
  const canonicalServiceMap = {
    addtowishlist: 'AddToWishlistService',
    addtowishlistservice: 'AddToWishlistService',
    searchinteraction: 'SearchInteractionService',
    searchinteractionservice: 'SearchInteractionService',
    homepageload: 'HomepageLoadService',
    homepageloadservice: 'HomepageLoadService',
    categoryselection: 'CategorySelectionService',
    categoryselectionservice: 'CategorySelectionService',
    productlistingview: 'ProductListingViewService',
    productlistingviewservice: 'ProductListingViewService',
    productdetailview: 'ProductDetailViewService',
    productdetailviewservice: 'ProductDetailViewService'
  };
  if (canonicalServiceMap[normalizedInput]) {
    return canonicalServiceMap[normalizedInput];
  }
  
  // If already a proper service name, keep it
  if (/Service$|API$|Processor$|Manager$|Gateway$/i.test(String(stepName))) {
    // Strip non-alphanumeric and convert to PascalCase (preserve casing, don't lowercase)
    const clean = String(stepName).replace(/[^a-zA-Z0-9\-_\s]/g, '').replace(/[\-_\s]+/g, ' ').trim();
    return clean.split(' ').filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('');
  }
  
  // Extract context information for more intelligent naming
  const description = context.description || '';
  const category = context.category || context.type || '';
  
  // Determine service suffix based on context
  let serviceSuffix = 'Service'; // default
  
  if (description.toLowerCase().includes('api') || context.endpoint) {
    serviceSuffix = 'API';
  } else if (description.toLowerCase().includes('process') || description.toLowerCase().includes('handle')) {
    serviceSuffix = 'Processor';
  } else if (description.toLowerCase().includes('manage') || description.toLowerCase().includes('control')) {
    serviceSuffix = 'Manager';
  } else if (description.toLowerCase().includes('gateway') || description.toLowerCase().includes('proxy')) {
    serviceSuffix = 'Gateway';
  } else if (category && !category.toLowerCase().includes('step')) {
    // Use category as suffix if it's meaningful
    serviceSuffix = category.charAt(0).toUpperCase() + category.slice(1) + 'Service';
  }
  
  // Clean service naming: remove redundant words and normalize format
  const cleaned = String(stepName)
    .replace(/[^a-zA-Z0-9_\-\s]/g, '')
    .replace(/\b(service|step|process|handler)\b/gi, '') // Remove redundant service-related words
    .trim();
    
  // Split camelCase and normalize spacing
  const spaced = cleaned
    .replace(/[\-_]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
    
  // Create clean service base name
  const serviceBase = spaced
    .split(' ')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  
  // Avoid double "Service" suffix and keep names concise  
  const baseName = serviceBase.replace(/Service$/, '');
  let serviceName = `${baseName}${serviceSuffix}`;
  
  // Additional cleanup: remove redundant words that make names too long
  serviceName = serviceName.replace(/ProcessService$/, 'Service');
  serviceName = serviceName.replace(/HandlerService$/, 'Service'); 
  serviceName = serviceName.replace(/StepService$/, 'Service');
  
  const normalizedServiceName = normalizeServiceIdentifier(serviceName);
  console.log(`[service-manager] Converting step "${stepName}" to clean service "${serviceName}"`);
  return serviceName;
}

// Get port for service using robust port manager
export async function getServicePort(stepName, companyName = null, journeyType = '', explicitServiceName = null) {
  if (!companyName) {
    console.warn('[service-manager] ⚠️ getServicePort called without companyName - this should not happen in production');
    return null;
  }
  
  const baseServiceName = explicitServiceName || getServiceNameFromStep(stepName);
  if (!baseServiceName) return null;
  
  // Create compound service name for internal tracking and port allocation.
  // Format: service-company-journey for collision-proof multi-journey environments.
  const internalServiceName = buildInternalServiceName(baseServiceName, companyName, journeyType);
  
  try {
    // Check if service already has a port allocated using the compound name
    // Use 'default' for company since internalServiceName already includes company/journey
    const existingPort = portManager.getServicePort(internalServiceName, 'default');
    if (existingPort) {
      console.log(`[service-manager] Service "${baseServiceName}" for ${companyName}/${journeyType || 'unknown'} already allocated to port ${existingPort}`);
      return existingPort;
    }
    
    // Allocate new port using robust port manager with compound name
    const port = await portManager.allocatePort(internalServiceName, 'default');
    console.log(`[service-manager] Service "${baseServiceName}" for ${companyName}/${journeyType || 'unknown'} allocated port ${port}`);
    return port;
    
  } catch (error) {
    console.error(`[service-manager] Failed to allocate port for ${baseServiceName}: ${error.message}`);
    throw error;
  }
}

// Cleanup dead service process references (never deletes metadata — auto-load uses it to restart).
function cleanupDeadServices() {
  const deadServices = [];

  for (const [serviceName, child] of Object.entries(childServices)) {
    if (child.killed || child.exitCode !== null) {
      deadServices.push(serviceName);
    }
  }

  deadServices.forEach(serviceName => {
    const meta = childServiceMeta[serviceName];
    delete childServices[serviceName];
    if (meta && meta.port) portManager.releasePort(meta.port, serviceName);
  });

  if (deadServices.length > 0) queuePersistServiceState();
}

// Start child service process
export async function startChildService(internalServiceName, scriptPath, portParam = null, env = {}) {
  // Use the original step name from env, not derived from service name
  const stepName = env.STEP_NAME;
  if (!stepName) {
    console.error(`[service-manager] No STEP_NAME provided for service ${internalServiceName}`);
    return null;
  }
  
  // Extract company context for tagging
  const companyName = env.COMPANY_NAME || 'DefaultCompany';
  const domain = env.DOMAIN || 'default.com';
  const industryType = env.INDUSTRY_TYPE || 'general';
  const journeyType = env.JOURNEY_TYPE || '';
  const createdByUserEmail = String(env.CREATED_BY_USER_EMAIL || '').trim().toLowerCase();
  const createdByUserName = String(env.CREATED_BY_USER_NAME || '').trim();
  const isAgenticRuntime = env.RUNTIME === 'python-langgraph';
  
  // dynatraceServiceName: clean base name for Dynatrace service entity (DT_TAGS carry company/journey context)
  const dynatraceServiceName = env.DYNATRACE_SERVICE_NAME || env.BASE_SERVICE_NAME || (env.STEP_NAME ? getServiceNameFromStep(env.STEP_NAME) : null) || String(internalServiceName).split('-')[0] || internalServiceName;
  
  let port; // Declare port outside try block for error handling
  try {
    // Use provided port if available, otherwise allocate new one
    if (portParam) {
      port = portParam;
      console.log(`[service-manager] Using pre-allocated port ${port} for ${dynatraceServiceName}`);
    } else {
      port = await getServicePort(stepName, companyName, journeyType);
      console.log(`[service-manager] Allocated new port ${port} for ${dynatraceServiceName}`);
    }
    console.log(`🚀 Starting child service: ${dynatraceServiceName} (${internalServiceName}) on port ${port} for company: ${companyName} (domain: ${domain}, industry: ${industryType}, journeyType: ${journeyType})`);
    
    // cwd: If a service-specific directory is provided (with its own package.json),
    // spawn the process there so OneAgent reads THAT package.json name instead of the parent's
    const spawnCwd = env._SERVICE_CWD || undefined;
    
    // Resolve otel.cjs path relative to project root for OTel initialization in child processes
    const otelBootstrap = path.resolve(__dirname, '..', 'otel.cjs');
    // Child services need OTel bootstrap for trace export and incoming trace context.
    // OneAgent remains responsible for native HTTP/BizEvent capture on /process.
    const disableChildOtel = false;
    const spawnArgs = isAgenticRuntime
      ? ['-m', 'uvicorn', 'langgraph_step_service:app', '--host', '0.0.0.0', '--port', String(port)]
      : (!disableChildOtel && fs.existsSync(otelBootstrap))
      ? [`--require`, otelBootstrap, `--title=${dynatraceServiceName}`, scriptPath, dynatraceServiceName]
      : [`--title=${dynatraceServiceName}`, scriptPath, dynatraceServiceName];
    const inheritedEnv = { ...process.env };
    const childMaxOldSpaceMb = Math.max(64, parseInt(process.env.CHILD_SERVICE_MAX_OLD_SPACE_MB || '128', 10));
    let existingNodeOpts = String(inheritedEnv.NODE_OPTIONS || '');
    if (existingNodeOpts.includes('otel.cjs')) {
      existingNodeOpts = existingNodeOpts.replace(/--require\s+[^\s]*otel\.cjs\s*/g, ' ');
    }
    existingNodeOpts = existingNodeOpts
      .replace(/--max-old-space-size=\d+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    inheritedEnv.NODE_OPTIONS = `${existingNodeOpts} --max-old-space-size=${childMaxOldSpaceMb}`.trim();

    const venvPython = path.join(__dirname, '..', '.venv', 'bin', 'python');
    const venvHasUvicorn = fs.existsSync(venvPython) && (() => {
      try {
        execSync(`${JSON.stringify(venvPython)} -c "import uvicorn"`, { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();
    const pythonExecutable = process.env.PYTHON_BIN || (venvHasUvicorn ? venvPython : 'python3');
    const child = spawn(isAgenticRuntime ? pythonExecutable : 'node', spawnArgs, {
      cwd: isAgenticRuntime ? path.join(__dirname, '..', 'python-agent') : spawnCwd,
      env: { 
        ...inheritedEnv,
        SERVICE_NAME: dynatraceServiceName, 
        FULL_SERVICE_NAME: internalServiceName,
        PORT: port,
        MAIN_SERVER_PORT: process.env.PORT || '8080',
        // Force unbuffered stdio so shutdown/flush logging isn't lost when the process is killed shortly after
        ...(isAgenticRuntime ? { PYTHONUNBUFFERED: '1' } : {}),
        // Company context for business observability
        COMPANY_NAME: companyName,
        DOMAIN: domain,
        INDUSTRY_TYPE: industryType,
        JOURNEY_TYPE: journeyType || 'unknown',
        CATEGORY: env.CATEGORY || 'general',
        MAIN_SERVER_PORT: '8080',
        // ═══════════════════════════════════════════════════════════════
        // DYNATRACE ONEAGENT - OFFICIAL ENVIRONMENT VARIABLES
        // These are the REAL variables that OneAgent reads for service detection
        // ═══════════════════════════════════════════════════════════════
        
        // 🔑 DT_APPLICATION_ID: Overrides package.json name for Web application id
        // This is what OneAgent uses for service detection/naming
        DT_APPLICATION_ID: dynatraceServiceName,
        
        // 🔑 DT_CUSTOM_PROP: Space-separated key=value pairs for OneAgent process metadata.
        DT_CUSTOM_PROP: (() => {
          const svc = String(dynatraceServiceName || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          const company = String(companyName || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          const dom = String(domain || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          const industry = String(industryType || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          const journey = String(journeyType || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          const step = String(stepName || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          return [
            `dtServiceName=${svc}`,
            `companyName=${company}`,
            `domain=${dom}`,
            `industryType=${industry}`,
            `journeyType=${journey}`,
            `stepName=${step}`,
          ].join(' ');
        })(),
        
        // 🏷️ DT_TAGS: Space-separated tags for Dynatrace. Include [Environment]
        // context keys used by existing Services deep-links and legacy key=value tags.
        DT_TAGS: (() => {
          const companyTag = companyName.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const serviceTag = dynatraceServiceName.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
          const industryTag = industryType.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const domainTag = domain.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const journeyTypeTag = (journeyType || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const journeyDetailTag = (env.JOURNEY_DETAIL || stepName || 'unknown_journey').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const stepTag = (stepName || 'unknown_step').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          return [
            `[Environment]company:${companyTag}`,
            `[Environment]journey-type:${journeyTypeTag}`,
            'app=bizobs-journey',
            'environment=ace-box',
            `company=${companyTag}`,
            `companyName=${companyTag}`,
            `service=${serviceTag}`,
            `industry=${industryTag}`,
            `industryType=${industryTag}`,
            `domain=${domainTag}`,
            `journey-type=${journeyTypeTag}`,
            `journeyType=${journeyTypeTag}`,
            `journey-detail=${journeyDetailTag}`,
            `stepName=${stepTag}`,
            `primary_tags.company=${companyTag}`,
            `primary_tags.journey_type=${journeyTypeTag}`,
            `primary_tags.domain=${domainTag}`,
            `primary_tags.industry=${industryTag}`,
          ].join(' ');
        })(),

        // Primary Grail tags (latest Dynatrace model) via OTel resource attributes.
        OTEL_RESOURCE_ATTRIBUTES: env.OTEL_RESOURCE_ATTRIBUTES || (() => {
          const companyTag = String(companyName || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const journeyTypeTag = String(journeyType || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const domainTag = String(domain || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const industryTag = String(industryType || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const serviceTag = String(dynatraceServiceName || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          return [
            `service.name=${serviceTag}`,
            `primary_tags.company=${companyTag}`,
            `primary_tags.journey_type=${journeyTypeTag}`,
            `primary_tags.domain=${domainTag}`,
            `primary_tags.industry=${industryTag}`,
          ].join(',');
        })(),
        
        // 📦 DT_RELEASE_*: Release tracking metadata
        DT_RELEASE_PRODUCT: 'BizObs-Demonstrator',
        DT_RELEASE_STAGE: 'production',
        DT_RELEASE_VERSION: '1.0.0',
        
        // 🔗 DT_CLUSTER_ID / DT_NODE_ID: Cluster and node identification
        DT_CLUSTER_ID: dynatraceServiceName,
        DT_NODE_ID: `${dynatraceServiceName}-node`,
        
        // 🔑 DT_APPLICATION_ID: Overrides package.json name for Web application id
        DT_APPLICATION_ID: dynatraceServiceName,
        
        // 📋 Internal env vars for app-level code (NOT read by OneAgent)
        DT_SERVICE_NAME: dynatraceServiceName,
        DYNATRACE_SERVICE_NAME: dynatraceServiceName,
        
        // Override inherited parent values that would confuse OneAgent
        DT_LOGICAL_SERVICE_NAME: dynatraceServiceName,
        DT_APPLICATION_NAME: dynatraceServiceName,
        DT_PROCESS_GROUP_NAME: dynatraceServiceName,
        // Node children export traces through otel.cjs; Python agentic children
        // configure their own exporter in langgraph_agent_service.py.
        OTEL_SDK_DISABLED: 'false',
        OTEL_TRACES_EXPORTER: isAgenticRuntime ? 'otlp' : (env.OTEL_TRACES_EXPORTER || 'otlp'),
        // The parent server may intentionally use always_off; child journeys
        // must sample their spans for trace and BizEvent correlation.
        OTEL_TRACES_SAMPLER: 'always_on',
        OTEL_METRICS_EXPORTER: 'none',
        OTEL_LOGS_EXPORTER: 'none',
        OTEL_SERVICE_NAME: isAgenticRuntime ? dynatraceServiceName : undefined,
        OTEL_EXPORTER_OTLP_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: '',
        OTEL_RESOURCE_ATTRIBUTES: env.OTEL_RESOURCE_ATTRIBUTES || (() => {
          const companyTag = String(companyName || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const journeyTypeTag = String(journeyType || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const domainTag = String(domain || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const industryTag = String(industryType || 'unknown').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const serviceTag = String(dynatraceServiceName || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          return [
            `service.name=${serviceTag}`,
            `primary_tags.company=${companyTag}`,
            `primary_tags.journey_type=${journeyTypeTag}`,
            `primary_tags.domain=${domainTag}`,
            `primary_tags.industry=${industryTag}`,
          ].join(',');
        })(),
        OTEL_NODE_RESOURCE_DETECTORS: 'none',
        OTEL_PROPAGATORS: 'tracecontext,baggage',
        OTEL_TRACES_SAMPLER: 'always_on',
        JOURNEY_NAME: env.JOURNEY_NAME || journeyType || 'unknown',
        ...env 
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    
    child.stdout.on('data', d => console.log(`[${dynatraceServiceName}] ${d.toString().trim()}`));
    child.stderr.on('data', d => console.error(`[${dynatraceServiceName}][ERR] ${d.toString().trim()}`));
    child.on('exit', code => {
      console.log(`[${dynatraceServiceName}] exited with code ${code}`);
      // If stopService is handling cleanup (saving to dormant), skip this
      if (child._beingStopped) return;
      delete childServices[internalServiceName];
      // Metadata intentionally kept — auto-load uses it to restart the service.
      portManager.releasePort(port, internalServiceName);
      queuePersistServiceState();
    });
    
    // Track startup time and metadata
    child.startTime = new Date().toISOString();
    const startTimeMs = Date.now();
    childServices[internalServiceName] = child;
    // Record metadata for future context checks
    childServiceMeta[internalServiceName] = { 
      companyName, 
      domain, 
      industryType,
      journeyType: journeyType || '',
      journeyDetail: env.JOURNEY_DETAIL || journeyType || '',
      // Must match desiredMeta.runtime in ensureServiceRunning's metaMismatch check.
      // Omitting this caused it to default to 'node' on every re-check, which never
      // equaled 'python-langgraph' for agentic services — forcing a false "context
      // change" restart (kill + respawn) on every single subsequent call for the
      // same service, producing EADDRINUSE crash-loops and lost service tracking.
      runtime: env.RUNTIME || 'node',
      createdByUserEmail,
      createdByUserName,
      startTime: startTimeMs,
      port,
      stepName: stepName,  // Include step name for UI display
      baseServiceName: dynatraceServiceName,
      // Keep key identity tied to the base service token, not the composed journey name.
      // Using the composed name here causes false context mismatches and restart churn.
      serviceKeyName: normalizeServiceIdentifier(env.BASE_SERVICE_NAME || dynatraceServiceName)
    };
    queuePersistServiceState();
    return child;
    
  } catch (error) {
    console.error(`[service-manager] Failed to start service ${dynatraceServiceName}: ${error.message}`);
    // Release port if allocation succeeded but service start failed
    if (port) {
      portManager.releasePort(port, internalServiceName);
    }
    throw error;
  }
}// Function to start services dynamically based on journey steps
export async function ensureServiceRunning(stepName, companyContext = {}) {
  // Block service creation during stop-everything sequence
  if (global.stoppingEverything) {
    console.log(`[service-manager] ⛔ Blocking service creation for ${stepName} — stoppingEverything is active`);
    return { port: null, serviceName: null, blocked: true };
  }
  
  // Block service creation for companies that are being stopped
  const companyName_ = companyContext.companyName || 'DefaultCompany';
  if (stoppedCompanies.has(companyName_)) {
    console.log(`[service-manager] ⛔ Blocking service creation for ${stepName} — company ${companyName_} is being stopped`);
    return { port: null, serviceName: null, blocked: true };
  }
  
  journeyLogger.log(`[service-manager] ensureServiceRunning called for step: ${stepName}`);
  
  // Use exact serviceName from payload if provided, otherwise auto-generate with context
  const stepContext = {
    description: companyContext.description || '',
    category: companyContext.category || companyContext.type || '',
    endpoint: companyContext.endpoint
  };
  
  const requestedServiceName = companyContext.serviceName || getServiceNameFromStep(stepName, stepContext);
  const baseServiceName = normalizeServiceIdentifier(requestedServiceName);
  
  // Extract company context with defaults
  const companyName = companyContext.companyName || 'DefaultCompany';
  const domain = companyContext.domain || 'default.com';
  const industryType = companyContext.industryType || 'general';
  const journeyType = companyContext.journeyType || '';
  const journeyDetail = companyContext.journeyDetail || journeyType || '';
  const createdByUserEmail = String(companyContext.createdByUserEmail || companyContext.userEmail || '').trim().toLowerCase();
  const createdByUserName = String(companyContext.createdByUserName || companyContext.userName || '').trim();
  const stepEnvName = companyContext.stepName || stepName;
  const category = stepContext.category || 'general';
  const runtime = companyContext.runtime || 'node';
  const readinessTimeout = Math.max(1000, Number(runtime === 'python-langgraph'
    ? process.env.SERVICE_AGENTIC_READINESS_TIMEOUT_MS || 30000
    : process.env.SERVICE_MANUAL_READINESS_TIMEOUT_MS || 15000) || 15000);
  
  // Create a unique service key per company and journey to prevent collisions at scale.
  // Format: service-company-journey
  const serviceRuntimeSuffix = runtime === 'python-langgraph' ? '-agentic' : '';
  const internalServiceName = `${buildInternalServiceName(baseServiceName, companyName, journeyType)}${serviceRuntimeSuffix}`;
  // dynatraceServiceName: enforce collision-proof lowercase identity in Dynatrace.
  // Format: stepname-companyname-journeytype
  const dynatraceServiceName = internalServiceName;
  journeyLogger.log(`[service-manager] Journey-specific service name: ${internalServiceName} (base: ${baseServiceName}, company: ${companyName}, journey: ${journeyType || 'unknown'})`);
  
  const desiredMeta = {
    companyName,
    domain,
    industryType,
    journeyType,
    journeyDetail,
    runtime,
    createdByUserEmail,
    createdByUserName,
    baseServiceName: dynatraceServiceName,
    serviceKeyName: baseServiceName,
    stepName: stepEnvName  // Include step name for UI display
  };

  return withServiceKeyLock(internalServiceName, async function decide() {
  const existing = childServices[internalServiceName];
  const existingMeta = childServiceMeta[internalServiceName];

  // Check for context mismatch to avoid collapsing different journeys together.
  // CRITICAL: Must match identically on companyName, journeyType, AND baseServiceName (serviceName)
  const metaMismatch = existingMeta && (
    existingMeta.companyName !== desiredMeta.companyName ||
    String(existingMeta.journeyType || '').trim().toLowerCase() !== String(desiredMeta.journeyType || '').trim().toLowerCase() ||
    normalizeServiceIdentifier(existingMeta.serviceKeyName || existingMeta.baseServiceName || '') !== normalizeServiceIdentifier(desiredMeta.serviceKeyName || desiredMeta.baseServiceName || '') ||
    (existingMeta.runtime || 'node') !== runtime ||
    existingMeta.domain !== desiredMeta.domain ||
    existingMeta.industryType !== desiredMeta.industryType
  );

  journeyLogger.log(`[service-manager] DEBUG: Service ${internalServiceName}, existing: ${!!existing}, meta: ${!!existingMeta}`);
  if (existingMeta) {
    journeyLogger.log(`[service-manager] DEBUG: Existing meta:`, JSON.stringify(existingMeta));
    journeyLogger.log(`[service-manager] DEBUG: Desired meta:`, JSON.stringify(desiredMeta));
    journeyLogger.log(`[service-manager] DEBUG: Meta mismatch: ${metaMismatch}`);
  }

  // If service exists and is still running AND context matches, return it immediately
  if (existing && !existing.killed && existing.exitCode === null && !metaMismatch) {
    if (existingMeta) {
      if (!existingMeta.createdByUserEmail && createdByUserEmail) existingMeta.createdByUserEmail = createdByUserEmail;
      if (!existingMeta.createdByUserName && createdByUserName) existingMeta.createdByUserName = createdByUserName;
      if (!existingMeta.journeyType && journeyType) existingMeta.journeyType = journeyType;
      if (!existingMeta.journeyDetail && journeyDetail) existingMeta.journeyDetail = journeyDetail;
    }
    journeyLogger.log(`[service-manager] Service ${internalServiceName} already running (PID: ${existing.pid}), reusing existing instance for ${companyName}`);
    // Return the port number
    return existingMeta?.port;
  }

  const normalizedCompany = normalizeServiceIdentifier(companyName);
  const aliasEntry = Object.entries(childServiceMeta).find(([candidateKey, meta]) => {
    if (candidateKey === internalServiceName || !meta) return false;
    if (normalizeServiceIdentifier(meta.companyName || '') !== normalizedCompany) return false;
    if (normalizeServiceIdentifier(meta.baseServiceName || '') !== normalizeServiceIdentifier(dynatraceServiceName)) return false;
    if (String(meta.journeyType || '').trim().toLowerCase() !== String(journeyType || '').trim().toLowerCase()) return false;
    if (String(meta.journeyDetail || '').trim().toLowerCase() !== String(journeyDetail || '').trim().toLowerCase()) return false;
    const candidateChild = childServices[candidateKey];
    return !!candidateChild && !candidateChild.killed && candidateChild.exitCode === null && !!meta.port;
  });
  if (aliasEntry) {
    const [aliasKey, aliasMeta] = aliasEntry;
    console.warn(`[service-manager] Duplicate service request for ${internalServiceName}; reusing ${aliasKey} on port ${aliasMeta.port}`);
    return aliasMeta.port;
  }

  if (serviceStartupPromises[internalServiceName]) {
    console.log(`[service-manager] Startup already in progress for ${internalServiceName}, waiting for existing start`);
    return serviceStartupPromises[internalServiceName];
  }

  if (!existing || metaMismatch) {
    const startupPromise = (async () => {
      if (existing && metaMismatch) {
        console.log(`[service-manager] Context change detected for ${internalServiceName}. Restarting service to apply new tags:`, JSON.stringify({ from: existingMeta, to: desiredMeta }));
        const oldMeta = childServiceMeta[internalServiceName];
        try { existing.kill('SIGTERM'); } catch {}
        delete childServices[internalServiceName];
        delete childServiceMeta[internalServiceName];
        // Free up the port using port manager
        if (oldMeta && oldMeta.port) {
          portManager.releasePort(oldMeta.port, internalServiceName);
        }
      }
      console.log(`[service-manager] Service ${internalServiceName} not running, starting it for company: ${companyName}...`);
      // Try to start with existing service file, fallback to dynamic service
      const specificServicePath = path.join(__dirname, `${internalServiceName}.cjs`);
      const stepWrapperPath = path.join(__dirname, 'runtime', 'step-wrapper.js');
      try {
        // Check if specific service exists
        if (fs.existsSync(specificServicePath)) {
          console.log(`[service-manager] Starting specific service: ${specificServicePath}`);
          await startChildService(internalServiceName, specificServicePath, null, { 
            STEP_NAME: stepEnvName,
            COMPANY_NAME: companyName,
            DOMAIN: domain,
            INDUSTRY_TYPE: industryType,
            CATEGORY: category,
            CREATED_BY_USER_EMAIL: createdByUserEmail,
            CREATED_BY_USER_NAME: createdByUserName,
            BASE_SERVICE_NAME: baseServiceName,
            DYNATRACE_SERVICE_NAME: dynatraceServiceName,
            JOURNEY_TYPE: journeyType,
            JOURNEY_DETAIL: companyContext.journeyDetail || journeyType || 'Unknown_Journey',
            RUNTIME: runtime
          });
          const meta = childServiceMeta[internalServiceName];
          const allocatedPort = meta?.port;
          // Wait for service health endpoint to be ready before returning port
          if (allocatedPort) {
            const ready = await isServiceReady(allocatedPort, readinessTimeout, runtime === 'python-langgraph' ? 'agentic-child-langgraph' : null);
            if (!ready) {
              console.error(`[service-manager] Service ${dynatraceServiceName} started but did not become ready on port ${allocatedPort}`);
              throw new Error(`Service ${dynatraceServiceName} not responding on port ${allocatedPort}`);
            }
          }
          return allocatedPort;
        } else {
          // ALLOCATE PORT BEFORE CREATING WRAPPER so we can include it in the wrapper
          // Use base service name for allocation; getServicePort composes the internal key.
          // Passing the already-composed dynatrace/internal name here causes double-compound
          // keys and breaks release matching (which leads to EADDRINUSE churn).
          const portServiceName = runtime === 'python-langgraph' ? `${baseServiceName}-agentic` : baseServiceName;
          const allocatedPort = await getServicePort(stepEnvName, companyName, journeyType, portServiceName);
          if (!allocatedPort) {
            throw new Error(`Failed to allocate port for ${dynatraceServiceName}`);
          }
          console.log(`[service-manager] Pre-allocated port ${allocatedPort} for ${dynatraceServiceName}`);
          console.log(`[service-manager] Starting dynamic service via shared wrapper: ${stepWrapperPath}`);
          await startChildService(internalServiceName, stepWrapperPath, allocatedPort, {
            STEP_NAME: stepEnvName,
            COMPANY_NAME: companyName,
            DOMAIN: domain,
            INDUSTRY_TYPE: industryType,
            CATEGORY: category,
            CREATED_BY_USER_EMAIL: createdByUserEmail,
            CREATED_BY_USER_NAME: createdByUserName,
            BASE_SERVICE_NAME: baseServiceName,
            DYNATRACE_SERVICE_NAME: dynatraceServiceName,
            JOURNEY_TYPE: journeyType,
            JOURNEY_NAME: companyContext.journeyName || journeyType || 'Unknown_Journey',
            JOURNEY_DETAIL: companyContext.journeyDetail || journeyType || stepName || 'Unknown_Journey',
            RUNTIME: runtime
          });
          // Wait for service health endpoint to be ready before returning port.
          // Python/agentic cold starts (heavy imports + Ollama connect) routinely take 15-25s,
          // far longer than Node's cold start — a flat 5s here caused false "did not start"
          // errors on nearly every fresh agentic journey.
          if (allocatedPort) {
            const ready = await isServiceReady(allocatedPort, readinessTimeout, runtime === 'python-langgraph' ? 'agentic-child-langgraph' : null);
            if (!ready) {
              console.error(`[service-manager] Service ${dynatraceServiceName} started but did not become ready on port ${allocatedPort}`);
              throw new Error(`Service ${dynatraceServiceName} not responding on port ${allocatedPort}`);
            }
          }
          return allocatedPort;
        }
      } catch (e) {
        console.error(`[service-manager] Failed to start service for step ${stepName}:`, e.message);
        return null;
      }
    })();

    serviceStartupPromises[internalServiceName] = startupPromise;
    try {
      return await startupPromise;
    } finally {
      delete serviceStartupPromises[internalServiceName];
    }
  } else {
    console.log(`[service-manager] Service ${internalServiceName} already running`);
    // Verify the service is actually responsive
    const meta = childServiceMeta[internalServiceName];
    if (meta && meta.port) {
      const isReady = await isServiceReady(meta.port, 1000);
      if (!isReady) {
        console.log(`[service-manager] Service ${internalServiceName} not responding, restarting...`);
        try { existing.kill('SIGTERM'); } catch {}
        delete childServices[internalServiceName];
        delete childServiceMeta[internalServiceName];
        // Free the port allocation and return to pool
        if (meta?.port) {
          portManager.releasePort(meta.port, internalServiceName);
          console.log(`[service-manager] Freed port ${meta.port} for unresponsive service ${internalServiceName}`);
        }
        // Restart the service (recurse into the locked decision logic directly —
        // NOT the outer ensureServiceRunning — to avoid deadlocking on our own lock)
        return decide();
      }
    }
  }
  
  // Return port number
  const meta = childServiceMeta[internalServiceName];
  return meta?.port;
  });
}

// Get all running services
export function getChildServices() {
  return childServices;
}

// Get service metadata
export function getChildServiceMeta() {
  return childServiceMeta;
}

/**
 * Initialize metrics for a service
 */
function initServiceMetrics(serviceName) {
  if (!serviceMetrics[serviceName]) {
    serviceMetrics[serviceName] = {
      requests: 0,
      errors: 0,
      lastRequest: null,
      startTime: Date.now(),
      lastHealthCheck: null,
      healthStatus: 'unknown',
      responseTime: []
    };
  }
  return serviceMetrics[serviceName];
}

/**
 * Record a request to a service
 */
export function recordServiceRequest(serviceName, responseTime, isError = false) {
  const metrics = initServiceMetrics(serviceName);
  metrics.requests++;
  metrics.lastRequest = Date.now();
  if (isError) metrics.errors++;
  if (responseTime) {
    metrics.responseTime.push(responseTime);
    // Keep only last 100 response times
    if (metrics.responseTime.length > 100) {
      metrics.responseTime.shift();
    }
  }
}

// Services are only made dormant by explicit user action — never by idle timeout.
// stopIdleServices removed intentionally; do not restore it.

/**
 * Get services grouped by company with detailed metrics
 */
export async function getServicesGroupedByCompany() {
  const byCompany = {};
  
  for (const [serviceName, child] of Object.entries(childServices)) {
    const meta = childServiceMeta[serviceName] || {};
    const companyName = meta.companyName || 'Unknown';
    
    if (!byCompany[companyName]) {
      byCompany[companyName] = {
        companyName,
        industryType: meta.industryType || 'unknown',
        services: [],
        totalServices: 0,
        runningServices: 0,
        totalRequests: 0,
        totalErrors: 0
      };
    }
    
    const metrics = initServiceMetrics(serviceName);
    const port = meta.port || 'unknown';
    const uptime = meta.startTime ? Date.now() - meta.startTime : 0;
    const isAlive = !child.killed && child.exitCode === null;
    
    // Check service health
    let healthStatus = 'unknown';
    if (isAlive && port !== 'unknown') {
      try {
        const isHealthy = await isServiceReady(port, 1000);
        healthStatus = isHealthy ? 'healthy' : 'unhealthy';
        metrics.lastHealthCheck = Date.now();
        metrics.healthStatus = healthStatus;
      } catch (e) {
        healthStatus = 'error';
      }
    } else {
      healthStatus = 'stopped';
    }
    
    // Calculate average response time
    const avgResponseTime = metrics.responseTime.length > 0
      ? metrics.responseTime.reduce((a, b) => a + b, 0) / metrics.responseTime.length
      : 0;
    
    const serviceInfo = {
      serviceName,
      displayName: meta.stepName || serviceName.replace('Service-' + companyName, ''),
      port,
      pid: child.pid,
      status: isAlive ? 'running' : 'stopped',
      healthStatus,
      uptime,
      uptimeFormatted: formatUptime(uptime),
      startTime: meta.startTime || null,
      requests: metrics.requests,
      errors: metrics.errors,
      errorRate: metrics.requests > 0 ? (metrics.errors / metrics.requests * 100).toFixed(2) : 0,
      lastRequest: metrics.lastRequest,
      lastRequestAgo: metrics.lastRequest ? Date.now() - metrics.lastRequest : null,
      avgResponseTime: avgResponseTime.toFixed(2),
      lastHealthCheck: metrics.lastHealthCheck
    };
    
    byCompany[companyName].services.push(serviceInfo);
    byCompany[companyName].totalServices++;
    if (isAlive) byCompany[companyName].runningServices++;
    byCompany[companyName].totalRequests += metrics.requests;
    byCompany[companyName].totalErrors += metrics.errors;
  }
  
  // Sort companies by name
  const sorted = Object.values(byCompany).sort((a, b) => a.companyName.localeCompare(b.companyName));
  
  return {
    companies: sorted,
    totalCompanies: sorted.length,
    totalServices: Object.keys(childServices).length,
    totalRunningServices: Object.values(childServices).filter(c => !c.killed && c.exitCode === null).length
  };
}

/**
 * Format uptime in human-readable format
 */
function formatUptime(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

// Stop all services and free all ports
export async function stopAllServices({ preserveDesiredState = false } = {}) {
  if (preserveDesiredState) {
    clearTimeout(persistStateTimer);
    await persistStateQueue;
    await persistServiceStateAtomic(SERVICE_STATE_FILE, buildServiceStateSnapshot());
    for (const [serviceName, child] of Object.entries(childServices)) {
      child._beingStopped = true;
      child.kill('SIGTERM');
      const meta = childServiceMeta[serviceName];
      if (meta?.port) portManager.releasePort(meta.port, serviceName);
    }
    return;
  }

  // First kill tracked services
  Object.values(childServices).forEach(child => {
    child.kill('SIGKILL');
  });
  
  // Move to dormant and clear all port allocations using port manager
  Object.keys(childServices).forEach(serviceName => {
    const meta = childServiceMeta[serviceName];
    if (meta) {
      moveServiceToDormant(serviceName, meta);
      if (meta.port) {
        portManager.releasePort(meta.port, serviceName);
      }
    }
    delete childServices[serviceName];
    delete childServiceMeta[serviceName];
  });
  queuePersistServiceState();
  console.log(`[service-manager] 💤 Moved ${Object.keys(dormantServices).length} service(s) to dormant`);
  
  // NUCLEAR OPTION: Kill ALL journey services by name, including zombies from previous server restarts
  console.log('[service-manager] 💣 Killing ALL journey services by name (including zombies)...');
  const { execSync } = await import('child_process');
  try {
    // Kill all journey service processes by name pattern
    execSync('pkill -9 -f "Service$"', { stdio: 'ignore' });
    console.log('[service-manager] ✅ All journey services killed by name pattern');
  } catch (e) {
    // pkill returns exit code 1 if no processes found, which is fine
    console.log('[service-manager] No additional journey services found to kill');
  }
  
  // Clean up any stale port allocations (services that died but weren't properly cleaned up)
  const cleaned = await portManager.cleanupStaleAllocations();
  console.log(`[service-manager] All services stopped and ports freed from port manager (${cleaned} stale allocations cleaned)`);
}

// Stop only customer journey services, preserve essential infrastructure services
export function stopCustomerJourneyServices() {
  const essentialServices = [
    'DiscoveryService-Dynatrace',
    'PurchaseService-Dynatrace', 
    'DataPersistenceService-Dynatrace'
  ];
  
  let stoppedCount = 0;
  Object.keys(childServices).forEach(serviceName => {
    // Preserve essential infrastructure services
    if (essentialServices.includes(serviceName)) {
      console.log(`[service-manager] Preserving essential service: ${serviceName}`);
      return;
    }
    
    // Stop customer journey services
    const child = childServices[serviceName];
    if (child) {
      child.kill('SIGTERM');
      stoppedCount++;
    }
    
    // Clear port allocation for stopped service
    const meta = childServiceMeta[serviceName];
    if (meta && meta.port) {
      portManager.releasePort(meta.port, serviceName);
    }
    delete childServices[serviceName];
    delete childServiceMeta[serviceName];
  });

  if (stoppedCount > 0) {
    queuePersistServiceState();
  }
  
  console.log(`[service-manager] Stopped ${stoppedCount} customer journey services, preserved ${essentialServices.length} essential services`);
}

/**
 * Stop services for a specific company only
 * Keeps other companies' services running (multi-tenant)
 */
export async function stopServicesForCompany(companyName) {
  if (!companyName) {
    console.warn('[service-manager] ⚠️ No companyName provided to stopServicesForCompany');
    return 0;
  }

  console.log(`[service-manager] 🎯 Stopping services for company: ${companyName}`);
  
  let stoppedCount = 0;
  const servicesToStop = [];

  // Find all services for this company
  Object.keys(childServices).forEach(serviceName => {
    const meta = childServiceMeta[serviceName];
    if (meta && meta.companyName === companyName) {
      servicesToStop.push({ serviceName, meta });
    }
  });

  // Stop each service
  for (const { serviceName, meta } of servicesToStop) {
    const child = childServices[serviceName];
    if (child) {
      try {
        child.kill('SIGKILL');
        stoppedCount++;
        console.log(`[service-manager] 🛑 Killed service: ${serviceName} for ${companyName}`);
      } catch (e) {
        console.warn(`[service-manager] ⚠️ Error killing ${serviceName}: ${e.message}`);
      }
    }

    // Move to dormant before cleanup
    moveServiceToDormant(serviceName, meta);

    // Release port
    if (meta.port) {
      portManager.releasePort(meta.port, serviceName);
    }

    // Clean up active tracking
    delete childServices[serviceName];
    delete childServiceMeta[serviceName];
  }

  if (stoppedCount > 0) {
    queuePersistServiceState();
  }

  // Also kill any zombie services for this company using pkill
  try {
    const { execSync } = await import('child_process');
    // This will kill services matching the company name pattern
    const killCommand = `pkill -9 -f "${companyName}.*Service$"`;
    execSync(killCommand, { stdio: 'ignore' });
    console.log(`[service-manager] ✅ Killed zombie services for ${companyName} using pkill`);
  } catch (e) {
    // pkill returns exit code 1 if no processes found
    console.log(`[service-manager] No zombie services found for ${companyName}`);
  }

  // Release all ports for this company
  const portsReleased = portManager.releasePortsForCompany(companyName);

  console.log(`[service-manager] ✅ Stopped ${stoppedCount} services for ${companyName} (${portsReleased} ports released)`);
  return stoppedCount;
}

/**
 * Stop a single service by name
 */
export async function stopService(serviceName) {
  if (!serviceName) {
    throw new Error('serviceName required');
  }

  const child = childServices[serviceName];
  if (!child) {
    throw new Error(`Service ${serviceName} not found`);
  }

  console.log(`[service-manager] 🛑 Stopping service: ${serviceName}`);

  // Mark that stopService is handling cleanup (prevents on-exit handler from deleting meta)
  child._beingStopped = true;

  try {
    child.kill('SIGTERM');
    
    // Wait for graceful shutdown
    await new Promise(resolve => {
      const timeout = setTimeout(() => {
        if (!child.killed) {
          console.log(`[service-manager] ⚠️ Forcing kill of ${serviceName}`);
          child.kill('SIGKILL');
        }
        resolve();
      }, 3000);
      
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    
    console.log(`[service-manager] ✅ Stopped service: ${serviceName}`);
  } catch (e) {
    console.warn(`[service-manager] ⚠️ Error stopping ${serviceName}: ${e.message}`);
  }

  // Release port
  const meta = childServiceMeta[serviceName];
  if (meta && meta.port) {
    portManager.releasePort(meta.port, serviceName);
  }

  // Move to dormant instead of deleting — preserve metadata for quick restart
  const dormantMeta = childServiceMeta[serviceName];
  if (dormantMeta) {
    moveServiceToDormant(serviceName, dormantMeta);
    console.log(`[service-manager] 💤 Service ${serviceName} moved to dormant (port was ${dormantMeta.port})`);
  }

  // Clean up active tracking
  delete childServices[serviceName];
  delete childServiceMeta[serviceName];
  queuePersistServiceState();
}

/**
 * Get all dormant services
 */
export function getDormantServices() {
  return { ...dormantServices };
}

export function getDormantCompanyNames() {
  return [...new Set(
    Object.values(dormantServices)
      .map((meta) => meta?.companyName)
      .filter(Boolean)
  )].sort((left, right) => left.localeCompare(right));
}

/**
 * Clear all dormant services
 */
export function clearDormantServices() {
  const count = Object.keys(dormantServices).length;
  for (const key of Object.keys(dormantServices)) {
    delete dormantServices[key];
  }
  queuePersistServiceState();
  console.log(`[service-manager] 🧹 Cleared ${count} dormant service(s)`);
  return count;
}

/**
 * Clear dormant services for a specific company
 */
export function clearDormantServicesForCompany(companyName) {
  let count = 0;
  for (const [key, meta] of Object.entries(dormantServices)) {
    if (meta.companyName === companyName) {
      delete dormantServices[key];
      count++;
    }
  }
  if (count > 0) {
    queuePersistServiceState();
  }
  console.log(`[service-manager] 🧹 Cleared ${count} dormant service(s) for ${companyName}`);
  return count;
}

// Convenience helper: ensure a service is started and ready (health endpoint responding)
export async function ensureServiceReadyForStep(stepName, companyContext = {}, timeoutMs = 8000) {
  const companyName = companyContext.companyName || 'DefaultCompany';
  const journeyType = companyContext.journeyType || '';

  // Start if not running and get the resolved port.
  let port = await ensureServiceRunning(stepName, companyContext);
  if (!port) {
    port = await getServicePort(stepName, companyName, journeyType);
  }

  const start = Date.now();
  while (true) {
    const ready = await isServiceReady(port, 1000);
    if (ready) return port;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Service for step ${stepName} not ready on port ${port} within ${timeoutMs}ms`);
    }
    // Nudge start in case child crashed
    const restartedPort = await ensureServiceRunning(stepName, companyContext);
    if (restartedPort) {
      port = restartedPort;
    }
  }
}

// Health monitoring function to detect and resolve port conflicts
export async function performHealthCheck() {
  const portStatus = portManager.getStatus();
  const healthResults = {
    totalServices: Object.keys(childServices).length,
    healthyServices: 0,
    unhealthyServices: 0,
    portConflicts: 0,
    availablePorts: portStatus.availablePorts,
    issues: []
  };
  
  for (const [serviceName, child] of Object.entries(childServices)) {
    const meta = childServiceMeta[serviceName];
    if (!meta || !meta.port) {
      healthResults.issues.push(`Service ${serviceName} has no port metadata`);
      continue;
    }
    
    try {
      const isHealthy = await isServiceReady(meta.port, 2000);
      if (isHealthy) {
        healthResults.healthyServices++;
      } else {
        healthResults.unhealthyServices++;
        healthResults.issues.push(`Service ${serviceName} not responding on port ${meta.port}`);
        
        // Try to restart unresponsive service
        console.log(`[service-manager] Health check: restarting unresponsive service ${serviceName}`);
        try {
          child.kill('SIGTERM');
          delete childServices[serviceName];
          delete childServiceMeta[serviceName];
          
          // Free the port using port manager
          if (meta && meta.port) {
            portManager.releasePort(meta.port, serviceName);
          }
          
          // Allow some time for cleanup
          await new Promise(resolve => setTimeout(resolve, 1000));
        } catch (error) {
          healthResults.issues.push(`Failed to restart service ${serviceName}: ${error.message}`);
        }
      }
    } catch (error) {
      healthResults.unhealthyServices++;
      healthResults.issues.push(`Health check failed for ${serviceName}: ${error.message}`);
    }
  }
  
  // Check for port conflicts using port manager status
  const pmStatus = portManager.getStatus();
  if (pmStatus.pendingAllocations > 0) {
    healthResults.issues.push(`${pmStatus.pendingAllocations} pending port allocations detected`);
  }
  
  return healthResults;
}

// Get comprehensive service status
export function getServiceStatus() {
  const portStatus = portManager.getStatus();
  return {
    activeServices: Object.keys(childServices).length,
    availablePorts: portStatus.availablePorts,
    allocatedPorts: portStatus.allocatedPorts,
  portRange: `${portManager.minPort || 8081}-${portManager.maxPort || 8120}`,
    services: Object.entries(childServices).map(([name, child]) => ({
      name,
      pid: child.pid,
      port: childServiceMeta[name]?.port || 'unknown',
      company: childServiceMeta[name]?.companyName || 'unknown',
      startTime: childServiceMeta[name]?.startTime || 'unknown',
      alive: !child.killed && child.exitCode === null
    }))
  };
}