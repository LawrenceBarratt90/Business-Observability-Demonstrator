import express from 'express';
import http from 'http';
import crypto, { randomBytes } from 'crypto';
import { context, propagation } from '@opentelemetry/api';
import fs from 'fs';
import path from 'path';
import { ensureServiceRunning, getServicePort, getServiceNameFromStep, getChildServices, getChildServiceMeta, stopServicesForCompany, stopAllServices, recordServiceRequest } from '../services/service-manager.js';
import loadRunnerManager from '../scripts/continuous-loadrunner.js';
// Import transaction tracking for volume-based chaos triggering
import { recordTransaction } from '../dist/agents/gremlin/autonomousScheduler.js';
// Import field repository — captures bizevent field schemas for Ollama AI tiles
import { captureFields } from '../services/field-repo.js';
import { runtimeConfig } from '../config/runtime-config.js';
import businessChaosCatalog from '../utils/businessChaosCatalog.cjs';
// Import Ollama step executor for agentic journeys
import { executeJourneyWithOllama } from '../services/ollama-step-executor.js';
import { executeManualJourney, executeAgenticJourney, registerPooledJourney, shouldRegisterPooledJourney } from '../services/worker-execution.js';

const router = express.Router();
const journeyLogger = process.env.BIZOBS_VERBOSE_JOURNEY_LOGS === 'true' ? console : { log() {} };

// ============ CONTINUOUS JOURNEY GENERATION ============
// Track active continuous journeys by company
const activeContinuousJourneys = new Map();
const activeAgenticJourneyLoads = new Map();
const CONTINUOUS_GEN_STATE_FILE = path.join(process.cwd(), 'logs', 'continuous-generation-state.json');

function getAgenticLoadKey(journey) {
  return `${journey.companyName || 'DefaultCompany'}::${journey.journeyType || journey.journeyName || 'agentic'}`;
}

function startAgenticJourneyLoad(journey, customerProfile, additionalFields, traceMetadata) {
  const key = getAgenticLoadKey(journey);
  const payload = {
    journey: { ...journey, executionEngine: 'agentic' },
    customerProfile,
    additionalFields,
    traceMetadata,
  };
  fetch(`http://127.0.0.1:${process.env.PORT || 8080}/api/loadrunner-service/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ui-autoload': 'true' },
    body: JSON.stringify({
      journey: payload.journey,
      ratePerMinute: Number(process.env.BIZOBS_AGENTIC_JOURNEY_RATE_PER_MINUTE || 1)
    }),
  }).then(async response => {
    const result = await response.json();
    journeyLogger.log(`[agentic-load] ${response.ok ? 'Started' : 'Failed'} ${key}: ${JSON.stringify(result)}`);
  }).catch(error => console.warn(`[agentic-load] ${key} failed: ${error.message}`));
  return true;
}

function stopAgenticJourneyLoad(companyName) {
  let stopped = 0;
  for (const [key, state] of activeAgenticJourneyLoads.entries()) {
    if (companyName && !key.startsWith(`${companyName}::`)) continue;
    state.stopped = true;
    if (state.timeoutId) clearTimeout(state.timeoutId);
    activeAgenticJourneyLoads.delete(key);
    stopped++;
  }
  return stopped;
}

// Save continuous generation state to disk
function saveContinuousGenState() {
  try {
    const state = {};
    for (const [key, value] of activeContinuousJourneys.entries()) {
      state[key] = value.config; // Save the config, not the timeout
    }
    fs.writeFileSync(CONTINUOUS_GEN_STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('[continuous-gen] Failed to save state:', err.message);
  }
}

// Load and restore continuous generation state on server start
function restoreContinuousGenState() {
  try {
    if (fs.existsSync(CONTINUOUS_GEN_STATE_FILE)) {
      const state = JSON.parse(fs.readFileSync(CONTINUOUS_GEN_STATE_FILE, 'utf8'));
      journeyLogger.log(`[continuous-gen] 🔄 Restoring ${Object.keys(state).length} continuous generation(s)...`);
      
      for (const [companyName, config] of Object.entries(state)) {
        journeyLogger.log(`[continuous-gen] Restarting continuous generation for ${companyName}`);
        startContinuousGeneration(config.journeyConfig, config.stepData, config.currentPayload, config.chained, config.thinkTimeMs);
      }
    }
  } catch (err) {
    console.error('[continuous-gen] Failed to restore state:', err.message);
  }
}

// Start continuous data generation for a journey (10-20 requests per minute)
function startContinuousGeneration(journeyConfig, stepData, currentPayload, chained, thinkTimeMs) {
  const { companyName } = currentPayload;
  const journeyKey = `${companyName}`;
  
  // Stop existing continuous generation for this company
  if (activeContinuousJourneys.has(journeyKey)) {
    journeyLogger.log(`[continuous-gen] Stopping existing generation for ${companyName}`);
    const entry = activeContinuousJourneys.get(journeyKey);
    clearTimeout(entry.timeoutId);
  }
  
  // Generate requests every 3-6 seconds (10-20 per minute)
  const minInterval = 3000; // 3 seconds = 20 per minute
  const maxInterval = 6000; // 6 seconds = 10 per minute
  
  journeyLogger.log(`[continuous-gen] 🔄 Starting continuous generation for ${companyName} (10-20 requests/min)`);
  
  const generateRequest = async () => {
    try {
      const customerId = `customer_${Math.floor(Math.random() * 10000)}`;
      const correlationId = crypto.randomUUID();
      const journeyId = `journey_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      const payload = {
        ...currentPayload,
        journeyId,
        customerId,
        correlationId,
        startTime: new Date().toISOString()
      };
      
      // Execute journey in background
      if (chained) {
        const first = stepData[0];
        if (!first) return;
        
        const firstPort = await ensureServiceRunning(first.stepName, { 
          ...currentPayload, 
          stepName: first.stepName, 
          serviceName: first.serviceName 
        });
        
        const chainedPayload = {
          journeyId: payload.journeyId,
          customerId: payload.customerId,
          correlationId: payload.correlationId,
          startTime: payload.startTime,
          companyName: payload.companyName,
          domain: payload.domain,
          industryType: payload.industryType,
          stepName: first.stepName,
          serviceName: first.serviceName,
          description: first.description,
          category: first.category,
          nextServices: stepData.slice(1).map(s => ({
            stepName: s.stepName,
            serviceName: s.serviceName,
            description: s.description,
            category: s.category,
            hasError: s.hasError,
            errorMessage: s.errorMessage
          })),
          additionalFields: payload.additionalFields,
          customerProfile: payload.customerProfile,
          traceMetadata: payload.traceMetadata
        };
        
        await makeServiceRequest(firstPort, first.serviceName, chainedPayload);
      } else {
        // Parallel execution
        for (const stepInfo of stepData) {
          const port = await ensureServiceRunning(stepInfo.stepName, { 
            ...currentPayload, 
            stepName: stepInfo.stepName, 
            serviceName: stepInfo.serviceName 
          });
          
          const stepPayload = {
            ...payload,
            stepName: stepInfo.stepName,
            serviceName: stepInfo.serviceName,
            description: stepInfo.description,
            category: stepInfo.category
          };
          
          await makeServiceRequest(port, stepInfo.serviceName, stepPayload);
          await new Promise(r => setTimeout(r, thinkTimeMs || 250));
        }
      }
      
      journeyLogger.log(`[continuous-gen] ✅ Generated journey ${journeyId} for ${companyName}`);
    } catch (error) {
      console.error(`[continuous-gen] ❌ Error generating journey for ${companyName}:`, error.message);
      console.error(`[continuous-gen] ❌ Stack:`, error.stack);
    }
  };
  
  // Schedule next request with random interval
  const scheduleNext = () => {
    const interval = Math.floor(Math.random() * (maxInterval - minInterval + 1)) + minInterval;
    const timeoutId = setTimeout(async () => {
      await generateRequest();
      scheduleNext();
    }, interval);
    
    // Store both timeout and config for persistence
    activeContinuousJourneys.set(journeyKey, {
      timeoutId,
      config: {
        journeyConfig,
        stepData,
        currentPayload,
        chained,
        thinkTimeMs
      }
    });
    
    // Save state to disk
    saveContinuousGenState();
  };
  
  // Start first request immediately
  generateRequest().then(() => scheduleNext());
  
  return journeyKey;
}

// Stop continuous generation for a company
function stopContinuousGeneration(companyName) {
  const journeyKey = `${companyName}`;
  if (activeContinuousJourneys.has(journeyKey)) {
    const entry = activeContinuousJourneys.get(journeyKey);
    clearTimeout(entry.timeoutId);
    activeContinuousJourneys.delete(journeyKey);
    saveContinuousGenState(); // Update persistent state
    journeyLogger.log(`[continuous-gen] 🛑 Stopped continuous generation for ${companyName}`);
    return true;
  }
  return false;
}

// Helper to make service requests
async function makeServiceRequest(port, serviceName, payload) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const options = {
      hostname: 'localhost',
      port: port,
      path: '/',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      timeout: 5000
    };
    
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        recordServiceRequest(serviceName, Date.now() - startedAt, res.statusCode >= 400);
        if (res.statusCode >= 400) {
          console.error(`[continuous-gen] ❌ Service ${serviceName} on port ${port} returned ${res.statusCode}`);
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          resolve({ status: 'ok', rawData: data });
        }
      });
    });
    
    req.on('error', (err) => {
      recordServiceRequest(serviceName, Date.now() - startedAt, true);
      console.error(`[continuous-gen] ❌ Request to ${serviceName} on port ${port} failed:`, err.message);
      reject(err);
    });
    
    req.on('timeout', () => {
      recordServiceRequest(serviceName, Date.now() - startedAt, true);
      console.error(`[continuous-gen] ⏱️ Timeout calling ${serviceName} on port ${port}`);
      req.destroy();
      reject(new Error('Request timeout'));
    });
    
    try {
      req.write(JSON.stringify(payload));
      req.end();
    } catch (err) {
      console.error(`[continuous-gen] ❌ Error writing payload to ${serviceName}:`, err.message);
      reject(err);
    }
  });
}

// Get status of continuous generation
function getContinuousGenerationStatus() {
  const status = {};
  for (const [key, timeoutId] of activeContinuousJourneys.entries()) {
    status[key] = {
      active: true,
      ratePerMinute: '10-20 requests'
    };
  }
  return status;
}
// ============ END CONTINUOUS GENERATION ============

// Default journey steps
const DEFAULT_JOURNEY_STEPS = [
  'Discovery', 'Awareness', 'Consideration', 'Purchase', 'Retention', 'Advocacy'
];

const TARGET_JOURNEY_STEP_COUNT = 6;

function normalizeJourneyStepCount(stepData, companyContext = {}) {
  const normalized = Array.isArray(stepData) ? [...stepData] : [];
  if (normalized.length === 0) {
    return DEFAULT_JOURNEY_STEPS.map((name) => ({ stepName: name, serviceName: null, description: '', category: '' }));
  }

  // Keep journey fan-out bounded and consistent for service creation and tracing.
  if (normalized.length > TARGET_JOURNEY_STEP_COUNT) {
    return normalized.slice(0, TARGET_JOURNEY_STEP_COUNT);
  }

  if (normalized.length < TARGET_JOURNEY_STEP_COUNT) {
    // What each fallback name actually checks, in business terms — used so an auto-added
    // step gets a real task instead of confessing "Auto-added step to maintain journey
    // integrity" as its description, which is what the AI prompt used to be built from.
    const fallbackTaskByName = {
      Validation: 'business rule and compliance validation',
      Fulfillment: 'order fulfillment and dispatch handling',
      'Post-Processing': 'post-transaction reconciliation and cleanup',
      'Data Persistence': 'durable storage and system-of-record update',
      Confirmation: 'customer confirmation and notification',
      'Follow-Up': 'post-journey follow-up and retention outreach',
    };
    const companyName = companyContext.companyName || 'the customer';
    const journeyType = companyContext.journeyType || companyContext.industryType || 'business';
    const isAgentic = companyContext.executionEngine === 'agentic';

    const fallbackNames = ['Validation', 'Fulfillment', 'Post-Processing', 'Data Persistence', 'Confirmation', 'Follow-Up'];
    const existingNames = new Set(normalized.map((s) => String(s?.stepName || '').toLowerCase()));
    let fallbackIndex = 0;

    while (normalized.length < TARGET_JOURNEY_STEP_COUNT) {
      let nextName = fallbackNames[fallbackIndex] || `Step${normalized.length + 1}`;
      fallbackIndex += 1;

      if (existingNames.has(nextName.toLowerCase())) {
        nextName = `${nextName} ${normalized.length + 1}`;
      }

      existingNames.add(nextName.toLowerCase());
      const baseTask = fallbackTaskByName[fallbackNames[fallbackIndex - 1]] || 'a supporting business check';
      let serviceName = getServiceNameFromStep(nextName);
      if (isAgentic && !serviceName.endsWith('_AgenticAI')) serviceName = `${serviceName}_AgenticAI`;

      normalized.push({
        stepName: nextName,
        serviceName,
        description: `Perform ${baseTask} for ${companyName}'s ${journeyType} journey.`,
        category: companyContext.industryType || 'business-process',
        autoGenerated: true,
        ...(isAgentic ? {
          aiPromptVariants: [
            {
              style: 'decision-focused',
              promptTemplate: `You are {serviceName}, an autonomous agentic AI service deciding the outcome of ${baseTask} for {customerId} in {companyName}'s {journeyType} journey.`,
              genericResponseTemplate: 'Decision made for the {actionPhrase} check.',
            },
            {
              style: 'risk-focused',
              promptTemplate: `You are {serviceName}, reviewing ${baseTask} for {customerId} to catch any risk or compliance issue before {companyName}'s {journeyType} journey proceeds.`,
              genericResponseTemplate: 'Risk review completed for the {actionPhrase} check.',
            },
          ],
        } : {}),
      });
    }
  }

  return normalized;
}

// Helper to infer a domain if missing
  function inferDomain(obj) {
    const d = obj?.domain || obj?.website || obj?.companyDomain || '';
    if (d)
      return d;
    const name = (obj?.companyName || 'default').toLowerCase().replace(/\s+/g, '');
    return `${name}.com`;
}

// Generate a concise journey detail name for Dynatrace tags
function generateJourneyDetail(payload, stepData) {
  // Try to extract from journey requirements or journey type
  if (payload.journey?.journeyType) {
    return payload.journey.journeyType.replace(/[^a-zA-Z0-9\s]/g, '').trim();
  }
  
  // Try to infer from step names - create a meaningful summary
  if (stepData && stepData.length > 0) {
    const firstStep = stepData[0]?.stepName || '';
    const lastStep = stepData.length > 1 ? stepData[stepData.length - 1]?.stepName : '';
    
    // Common journey patterns
    if (firstStep.toLowerCase().includes('discovery') || firstStep.toLowerCase().includes('landing')) {
      if (lastStep.toLowerCase().includes('purchase') || lastStep.toLowerCase().includes('checkout')) {
        return 'Purchase Journey';
      } else if (lastStep.toLowerCase().includes('trial') || lastStep.toLowerCase().includes('signup')) {
        return 'Trial Signup';
      } else if (lastStep.toLowerCase().includes('subscription') || lastStep.toLowerCase().includes('upgrade')) {
        return 'Subscription Journey';
      } else if (lastStep.toLowerCase().includes('support') || lastStep.toLowerCase().includes('service')) {
        return 'Support Journey';
      }
    }
    
    // Fallback to first step + flow
    if (firstStep) {
      return `${firstStep.replace(/([a-z])([A-Z])/g, '$1 $2')} Flow`;
    }
  }
  
  // Final fallback
  return 'Customer Journey';
}

// Extract Dynatrace tracing headers from incoming request
function extractTracingHeaders(req) {
  const tracingHeaders = {};
  
  // Extract all potential Dynatrace and tracing headers
  const headerKeys = Object.keys(req.headers || {});
  for (const key of headerKeys) {
    const lowerKey = key.toLowerCase();
    // Capture Dynatrace, W3C Trace Context, and other distributed tracing headers
    if (lowerKey.startsWith('x-dynatrace') || 
        lowerKey.startsWith('traceparent') || 
        lowerKey.startsWith('tracestate') || 
        lowerKey.startsWith('x-trace') || 
        lowerKey.startsWith('x-request-id') || 
        lowerKey.startsWith('x-correlation-id') || 
        lowerKey.startsWith('x-span-id') || 
        lowerKey.startsWith('dt-') ||
        lowerKey.startsWith('uber-trace-id')) {
      tracingHeaders[key] = req.headers[key];
    }
  }
  
  return tracingHeaders;
}

// --- Customer-specific error profiles and helpers ---
const CUSTOMER_ERROR_PROFILES = {
  'acme corp': {
    errorRate: 0.15,
    errorTypes: ['payment_gateway_timeout', 'inventory_service_down', 'authentication_failure'],
    httpErrors: [500, 503, 429],
    problematicSteps: ['checkout', 'payment', 'order confirmation']
  },
  'globex corporation': {
    errorRate: 0.25,
    errorTypes: ['database_connection_lost', 'third_party_api_failure', 'rate_limit_exceeded'],
    httpErrors: [500, 502, 503, 429],
    problematicSteps: ['product selection', 'cart', 'verification']
  },
  'initech': {
    errorRate: 0.08,
    errorTypes: ['session_timeout', 'validation_error', 'temporary_service_unavailable'],
    httpErrors: [408, 422, 503],
    problematicSteps: ['discovery', 'application', 'login']
  },
  'stark industries': {
    errorRate: 0.05,
    errorTypes: ['minor_validation_warning', 'cache_miss'],
    httpErrors: [422, 404],
    problematicSteps: ['customization']
  },
  'umbrella corporation': {
    errorRate: 0.35,
    errorTypes: ['security_breach_detected', 'system_contamination', 'containment_failure', 'biohazard_alert'],
    httpErrors: [500, 503, 502],
    problematicSteps: ['verification', 'security', 'data processing', 'confirmation']
  },
  'default': {
    errorRate: 0.12,
    errorTypes: ['network_timeout', 'service_unavailable', 'validation_failed'],
    httpErrors: [500, 503, 422],
    problematicSteps: ['checkout', 'verification']
  }
};

function generateErrorMessage(errorType, stepName) {
  const messages = {
    payment_gateway_timeout: `Payment gateway timeout during ${stepName}`,
    inventory_service_down: `Inventory service unavailable for ${stepName}`,
    authentication_failure: `Authentication failed during ${stepName}`,
    database_connection_lost: `Database connection lost while processing ${stepName}`,
    third_party_api_failure: `Third-party API failure in ${stepName}`,
    rate_limit_exceeded: `Rate limit exceeded for ${stepName}`,
    session_timeout: `Session expired during ${stepName}`,
    validation_error: `Validation error during ${stepName}`,
    temporary_service_unavailable: `Service temporarily unavailable for ${stepName}`,
    minor_validation_warning: `Minor validation issue during ${stepName}`,
    cache_miss: `Cache miss in ${stepName}`,
    security_breach_detected: `SECURITY ALERT during ${stepName}`,
    system_contamination: `System contamination in ${stepName}`,
    containment_failure: `Containment failure during ${stepName}`,
    biohazard_alert: `Biohazard alert in ${stepName}`,
    network_timeout: `Network timeout during ${stepName}`,
    service_unavailable: `Service unavailable for ${stepName}`,
    validation_failed: `Validation failed in ${stepName}`
  };
  return messages[errorType] || `Unknown error in ${stepName}`;
}

function computeCustomerError(customerName, stepName) {
  const errorInjectionEnabled = runtimeConfig.featureFlags?.errorInjectionEnabled !== false;
  
  if (!errorInjectionEnabled) {
    // Feature flag disabled - no errors
    return { hasError: false, reason: 'feature_flag_disabled' };
  }
  
  const key = String(customerName || '').toLowerCase().trim();
  const profile = CUSTOMER_ERROR_PROFILES[key] || CUSTOMER_ERROR_PROFILES.default;
  const isProblematic = profile.problematicSteps.some(s =>
    String(stepName || '').toLowerCase().includes(s)
  );
  const effectiveRate = Math.min(0.95, profile.errorRate * (isProblematic ? 1.5 : 1));
  if (Math.random() < effectiveRate) {
    const errorType = profile.errorTypes[Math.floor(Math.random() * profile.errorTypes.length)];
    const httpStatus = profile.httpErrors[Math.floor(Math.random() * profile.httpErrors.length)];
    return {
      hasError: true,
      errorType,
      httpStatus,
      errorMessage: generateErrorMessage(errorType, stepName),
      retryable: httpStatus !== 400 && httpStatus !== 404 && httpStatus !== 422,
      severity: httpStatus >= 500 ? 'critical' : httpStatus >= 400 ? 'warning' : 'info'
    };
  }
  return { hasError: false };
}

// Generate realistic additionalFields ensuring ALL fields are included (agnostic approach)
function generateAdditionalFields(existingFields, companyName, customerIndex) {
  // Start with existing fields or empty object
  const fields = (existingFields && typeof existingFields === 'object') ? { ...existingFields } : {};
  const preservedFields = (existingFields && typeof existingFields === 'object') ? { ...existingFields } : {};
  
  // Default arrays for fallback values
  const devices = ['mobile', 'desktop', 'tablet'];
  const browsers = ['Chrome', 'Safari', 'Firefox', 'Edge'];
  const locations = ['London, UK', 'Manchester, UK', 'Birmingham, UK', 'Leeds, UK', 'Liverpool, UK'];
  const channels = ['organic', 'paid_search', 'social', 'email', 'direct'];
  const intents = ['purchase', 'research', 'comparison', 'support'];
  const loyaltyTypes = ['new', 'returning', 'vip', 'lapsed'];
  const productNames = ['Premium Product', 'Standard Product', 'Budget Product', 'Deluxe Product'];
  const productTypes = ['Electronics', 'Clothing', 'Home & Garden', 'Sports'];

  // Ensure core fields are present (use existing or generate defaults)
  if (fields.deviceType == null) fields.deviceType = devices[customerIndex % devices.length];
  if (fields.browser == null) fields.browser = browsers[customerIndex % browsers.length];
  if (fields.location == null) fields.location = locations[customerIndex % locations.length];
  if (fields.entryChannel == null) fields.entryChannel = channels[customerIndex % channels.length];
  if (fields.customerIntent == null) fields.customerIntent = intents[customerIndex % intents.length];
  if (fields.loyaltyStatus == null) fields.loyaltyStatus = loyaltyTypes[customerIndex % loyaltyTypes.length];
  if (fields.abandonmentRisk == null) fields.abandonmentRisk = customerIndex % 3 === 0 ? 'high' : customerIndex % 2 === 0 ? 'medium' : 'low';
  if (fields.conversionProbability == null) fields.conversionProbability = Math.round((0.6 + (customerIndex % 4) * 0.1) * 100) / 100;
  if (fields.sessionDuration == null) fields.sessionDuration = 300 + (customerIndex * 60);
  if (fields.pageViews == null) fields.pageViews = 3 + (customerIndex % 5);

  // Ensure product fields are present (use existing arrays/values or generate defaults)
  // If arrays exist, preserve them; if single values exist, preserve them; otherwise generate arrays
  if (fields.Productname == null && fields.ProductName == null) {
    fields.Productname = [
      productNames[customerIndex % productNames.length],
      productNames[(customerIndex + 1) % productNames.length],
      productNames[(customerIndex + 2) % productNames.length]
    ];
  }
  if (fields.ProductId == null) {
    fields.ProductId = [
      `SKU${1000 + customerIndex}`,
      `SKU${1001 + customerIndex}`,
      `SKU${1002 + customerIndex}`
    ];
  }
  if (fields.ProductType == null) {
    fields.ProductType = [
      productTypes[customerIndex % productTypes.length],
      productTypes[(customerIndex + 1) % productTypes.length],
      productTypes[(customerIndex + 2) % productTypes.length]
    ];
  }
  if (fields.Price == null && fields.ProductCost == null) {
    fields.Price = [
      29.99 + (customerIndex * 5),
      39.99 + (customerIndex * 5),
      49.99 + (customerIndex * 5)
    ];
  }

  // REVENUE AND FINANCIAL METRICS
  if (fields.transactionValue == null) fields.transactionValue = Math.round((50 + (customerIndex * 25) + Math.random() * 200) * 100) / 100;
  if (fields.orderTotal == null) fields.orderTotal = Math.round((75 + (customerIndex * 35) + Math.random() * 300) * 100) / 100;
  if (fields.averageOrderValue == null) fields.averageOrderValue = Math.round((85 + (customerIndex * 20)) * 100) / 100;
  if (fields.customerLifetimeValue == null) fields.customerLifetimeValue = Math.round((500 + (customerIndex * 150) + Math.random() * 1000) * 100) / 100;
  if (fields.revenuePerCustomer == null) fields.revenuePerCustomer = Math.round((200 + (customerIndex * 75)) * 100) / 100;
  if (fields.profitMargin == null) fields.profitMargin = Math.round((0.15 + (customerIndex % 4) * 0.05) * 100) / 100;
  if (fields.discountApplied == null) fields.discountApplied = customerIndex % 3 === 0 ? Math.round((5 + Math.random() * 15) * 100) / 100 : 0;
  if (fields.taxAmount == null) fields.taxAmount = Math.round((fields.orderTotal * 0.08) * 100) / 100;
  if (fields.shippingCost == null) fields.shippingCost = customerIndex % 2 === 0 ? Math.round((5 + Math.random() * 15) * 100) / 100 : 0;
  
  // PRICING AND TIER INFORMATION
  if (fields.pricingTier == null) fields.pricingTier = ['Bronze', 'Silver', 'Gold', 'Platinum'][customerIndex % 4];
  if (fields.subscriptionLevel == null) fields.subscriptionLevel = ['Basic', 'Premium', 'Enterprise', 'Ultimate'][customerIndex % 4];
  if (fields.membershipStatus == null) fields.membershipStatus = ['Regular', 'VIP', 'Elite', 'Ambassador'][customerIndex % 4];
  if (fields.contractValue == null) fields.contractValue = Math.round((1000 + (customerIndex * 500) + Math.random() * 5000) * 100) / 100;
  if (fields.annualRevenue == null) fields.annualRevenue = Math.round((fields.customerLifetimeValue * 2.5) * 100) / 100;
  
  // BUSINESS INTELLIGENCE METRICS
  if (fields.acquisitionCost == null) fields.acquisitionCost = Math.round((25 + (customerIndex * 10) + Math.random() * 50) * 100) / 100;
  if (fields.retentionProbability == null) fields.retentionProbability = Math.round((0.7 + (customerIndex % 3) * 0.1) * 100) / 100;
  if (fields.churnRisk == null) fields.churnRisk = customerIndex % 4 === 0 ? 'high' : customerIndex % 3 === 0 ? 'medium' : 'low';
  if (fields.upsellPotential == null) fields.upsellPotential = Math.round((fields.customerLifetimeValue * 0.3) * 100) / 100;
  if (fields.crossSellOpportunity == null) fields.crossSellOpportunity = customerIndex % 2 === 0 ? 'high' : 'medium';
  if (fields.customerSegmentValue == null) fields.customerSegmentValue = ['High-Value', 'Mid-Value', 'Standard', 'Budget'][customerIndex % 4];
  if (fields.marketSegment == null) fields.marketSegment = ['Enterprise', 'SMB', 'Mid-Market', 'Startup'][customerIndex % 4];
  
  // PERFORMANCE AND CONVERSION METRICS
  if (fields.conversionRate == null) fields.conversionRate = Math.round((0.05 + (customerIndex % 5) * 0.02) * 100) / 100;
  if (fields.engagementScore == null) fields.engagementScore = Math.round((60 + (customerIndex * 8) + Math.random() * 25) * 100) / 100;
  if (fields.satisfactionRating == null) fields.satisfactionRating = Math.round((3.5 + (customerIndex % 3) * 0.5) * 100) / 100;
  if (fields.netPromoterScore == null) fields.netPromoterScore = Math.round((40 + (customerIndex % 6) * 10) * 100) / 100;
  if (fields.purchaseFrequency == null) fields.purchaseFrequency = Math.round((2 + (customerIndex % 4) * 1.5) * 100) / 100;
  if (fields.timeToConversion == null) fields.timeToConversion = Math.round((5 + (customerIndex * 2) + Math.random() * 10) * 100) / 100;
  
  // COMPETITIVE AND MARKET POSITIONING
  if (fields.competitiveAdvantage == null) fields.competitiveAdvantage = ['Price', 'Quality', 'Service', 'Innovation'][customerIndex % 4];
  if (fields.marketShare == null) fields.marketShare = Math.round((0.05 + (customerIndex % 3) * 0.03) * 100) / 100;
  if (fields.brandLoyalty == null) fields.brandLoyalty = ['Low', 'Medium', 'High', 'Very High'][customerIndex % 4];
  if (fields.competitorComparison == null) fields.competitorComparison = ['Better', 'Similar', 'Superior', 'Leading'][customerIndex % 4];
  
  // OPERATIONAL EFFICIENCY METRICS
  if (fields.processingTime == null) fields.processingTime = Math.round((10 + (customerIndex * 5) + Math.random() * 20) * 100) / 100;
  if (fields.operationalCost == null) fields.operationalCost = Math.round((fields.revenuePerCustomer * 0.4) * 100) / 100;
  if (fields.efficiencyRating == null) fields.efficiencyRating = Math.round((70 + (customerIndex % 4) * 7.5) * 100) / 100;
  if (fields.resourceUtilization == null) fields.resourceUtilization = Math.round((0.6 + (customerIndex % 3) * 0.15) * 100) / 100;
  if (fields.costPerAcquisition == null) fields.costPerAcquisition = Math.round((fields.acquisitionCost * 1.2) * 100) / 100;
  
  // RISK AND COMPLIANCE METRICS
  if (fields.riskLevel == null) fields.riskLevel = ['Low', 'Medium', 'High', 'Critical'][customerIndex % 4];
  if (fields.complianceScore == null) fields.complianceScore = Math.round((85 + (customerIndex % 3) * 5) * 100) / 100;
  if (fields.fraudRisk == null) fields.fraudRisk = customerIndex % 5 === 0 ? 'high' : customerIndex % 3 === 0 ? 'medium' : 'low';
  if (fields.securityRating == null) fields.securityRating = ['A', 'B', 'C', 'A+'][customerIndex % 4];
  
  // FORECASTING AND GROWTH METRICS
  if (fields.growthPotential == null) fields.growthPotential = Math.round((fields.customerLifetimeValue * 0.25) * 100) / 100;
  if (fields.futureValue == null) fields.futureValue = Math.round((fields.customerLifetimeValue * 1.5) * 100) / 100;
  if (fields.expansionOpportunity == null) fields.expansionOpportunity = ['Limited', 'Moderate', 'High', 'Exceptional'][customerIndex % 4];
  if (fields.marketTrend == null) fields.marketTrend = ['Declining', 'Stable', 'Growing', 'Expanding'][customerIndex % 4];
  if (fields.seasonalImpact == null) fields.seasonalImpact = Math.round((0.1 + (customerIndex % 3) * 0.05) * 100) / 100;

  for (const [key, value] of Object.entries(preservedFields)) {
    if (value !== undefined && value !== null) {
      fields[key] = value;
    }
  }

  return fields;
}

function applySemanticChaosMutation(payload, step) {
  const directive = payload?.chaosDirective || step?.originalStep?.chaosDirective || step?.chaosDirective || null;
  const faultType = String(directive?.faultType || directive?.type || step?.originalStep?.errorPlan || '').toLowerCase();
  const targetField = String(directive?.targetField || step?.originalStep?.errorHint || '').toLowerCase();

  const mutation = businessChaosCatalog.applyBusinessChaosMutation({
    additionalFields: payload.additionalFields || {},
    faultType,
    targetField,
    stepName: payload.stepName || step?.stepName || null,
    impact: directive?.businessImpact || directive?.impact || null,
  });

  if (!mutation.matchedFaultType) {
    return payload;
  }

  payload.additionalFields = mutation.additionalFields;

  return payload;
}

// Generate realistic customerProfile if missing or empty
function generateCustomerProfile(existingProfile, companyName, customerIndex) {
  if (existingProfile && Object.keys(existingProfile).length > 0) {
    return existingProfile; // Use existing profile if available
  }
  
  const demographics = ['millennials 25-40', 'gen-x 41-55', 'gen-z 18-25', 'boomers 56-70'];
  const painPoints = ['high prices', 'poor quality', 'complex checkout', 'poor support'];
  const goals = ['quality products', 'fast delivery', 'reliable service', 'unique products'];
  
  return {
    userId: `user_${companyName.toLowerCase()}_${customerIndex + 1}`,
    email: `customer${customerIndex + 1}@example.com`,
    demographic: demographics[customerIndex % demographics.length],
    painPoints: painPoints[customerIndex % painPoints.length],
    goals: goals[customerIndex % goals.length],
    customerTier: customerIndex % 4 === 0 ? 'premium' : customerIndex % 3 === 0 ? 'gold' : 'standard',
    registrationDate: new Date(Date.now() - (customerIndex * 30 * 24 * 60 * 60 * 1000)).toISOString().split('T')[0]
  };
}

// Generate realistic traceMetadata if missing or empty
function generateTraceMetadata(existingMetadata, correlationId, customerIndex) {
  if (existingMetadata && Object.keys(existingMetadata).length > 0) {
    return existingMetadata; // Use existing metadata if available
  }
  
  const campaigns = ['summer2025', 'autumn_sale', 'black_friday', 'new_year', 'spring_launch'];
  const segments = ['consumer', 'business', 'enterprise', 'student', 'senior'];
  const sources = ['organic', 'paid', 'social', 'email'];
  
  return {
    correlationId: correlationId,
    sessionId: `session_${Date.now()}_${customerIndex}`,
    businessContext: {
      campaignSource: sources[customerIndex % sources.length],
      campaignName: campaigns[customerIndex % campaigns.length],
      customerSegment: segments[customerIndex % segments.length],
      businessValue: 500 + (customerIndex * 200),
      acquisitionCost: 25 + (customerIndex * 5),
      expectedLifetimeValue: 1000 + (customerIndex * 300)
    }
  };
}

// Generate dynamic service name based on AI/Copilot response details
function generateDynamicServiceName(stepName, description = '', category = '', originalStep = {}) {
  const preferred = originalStep?.serviceName || stepName;
  const normalized = getServiceNameFromStep(preferred, { description, category });
  journeyLogger.log(`[journey-sim] Generated dynamic service name: ${stepName} -> ${normalized}`);
  return normalized;
}

// Circuit breaker state per service
const circuitBreakerState = new Map();

// Initialize circuit breaker for a service
function initCircuitBreaker(serviceName) {
  if (!circuitBreakerState.has(serviceName)) {
    circuitBreakerState.set(serviceName, {
      failureCount: 0,
      lastFailureTime: 0,
      state: 'CLOSED', // CLOSED, OPEN, HALF_OPEN
      threshold: 1000, // Temporarily high threshold to see actual errors
      timeout: 10000 // 10 seconds before half-open
    });
  }
  return circuitBreakerState.get(serviceName);
}

// Check if circuit breaker allows request
function canMakeRequest(serviceName) {
  const breaker = initCircuitBreaker(serviceName);
  const now = Date.now();
  
  if (breaker.state === 'CLOSED') {
    return true;
  } else if (breaker.state === 'OPEN') {
    if (now - breaker.lastFailureTime > breaker.timeout) {
      breaker.state = 'HALF_OPEN';
      return true;
    }
    return false;
  } else if (breaker.state === 'HALF_OPEN') {
    return true;
  }
  return false;
}

// Record success/failure for circuit breaker
function recordResult(serviceName, success) {
  const breaker = initCircuitBreaker(serviceName);
  
  if (success) {
    breaker.failureCount = 0;
    breaker.state = 'CLOSED';
  } else {
    breaker.failureCount++;
    breaker.lastFailureTime = Date.now();
    
    if (breaker.failureCount >= breaker.threshold) {
      breaker.state = 'OPEN';
      journeyLogger.log(`[journey-sim] Circuit breaker OPENED for ${serviceName} after ${breaker.failureCount} failures`);
    }
  }
}

// Call a service with improved error handling and retry logic
async function callDynamicService(stepName, port, payload, incomingHeaders = {}) {
  // Check circuit breaker first
  if (!canMakeRequest(stepName)) {
    const breaker = circuitBreakerState.get(stepName);
    journeyLogger.log(`[journey-sim] Circuit breaker OPEN for ${stepName}, returning fallback response`);
    
    return {
      status: 'failed',
      httpStatus: 503,
      error: `Service ${stepName} circuit breaker is OPEN`,
      errorType: 'circuit_breaker_open',
      serviceName: stepName,
      timestamp: new Date().toISOString(),
      circuitBreakerState: breaker.state,
      fallback: true
    };
  }

  return new Promise((resolve, reject) => {
    // Build outgoing headers by preserving tracing headers when present
    const headers = {
      'Content-Type': 'application/json',
      'x-correlation-id': incomingHeaders['x-correlation-id'] || payload.correlationId || ''
    };

    // Helper to ensure a valid W3C traceparent (version-00)
    function ensureTraceparent(hdrs, correlationId) {
      // If already provided, validate and return it
      if (hdrs['traceparent']) {
        const tp = hdrs['traceparent'];
        // Basic W3C traceparent validation: 00-{32hex}-{16hex}-{2hex}
        if (/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(tp)) {
          return tp;
        }
        console.warn(`[journey-sim] Invalid traceparent format: ${tp}, generating new one`);
      }
      
      // Generate a new W3C traceparent
      try {
        const traceId = crypto.randomBytes(16).toString('hex');
        const spanId = crypto.randomBytes(8).toString('hex');
        // flags 01 = sampled
        const traceparent = `00-${traceId}-${spanId}-01`;
        journeyLogger.log(`[journey-sim] Generated new traceparent: ${traceparent} (correlationId: ${correlationId})`);
        return traceparent;
      } catch (e) {
        // Fallback using timestamp + correlation ID for deterministic but unique IDs
        const timestamp = Date.now().toString(16).padStart(16, '0');
        const corrHash = correlationId ? crypto.createHash('md5').update(correlationId).digest('hex').slice(0, 16) : Math.random().toString(16).slice(2, 18).padEnd(16, '0');
        const traceId = (timestamp + corrHash).slice(0, 32);
        const spanId = Math.random().toString(16).slice(2, 18).padEnd(16, '0').slice(0, 16);
        const fallbackTraceparent = `00-${traceId}-${spanId}-01`;
        journeyLogger.log(`[journey-sim] Fallback traceparent generated: ${fallbackTraceparent}`);
        return fallbackTraceparent;
      }
    }

    // Copy known tracing headers if present
    if (incomingHeaders['traceparent']) headers['traceparent'] = incomingHeaders['traceparent'];
    if (incomingHeaders['tracestate']) headers['tracestate'] = incomingHeaders['tracestate'];
    if (incomingHeaders['x-dynatrace-trace-id']) headers['x-dynatrace-trace-id'] = incomingHeaders['x-dynatrace-trace-id'];
    if (incomingHeaders['x-dynatrace-parent-span-id']) headers['x-dynatrace-parent-span-id'] = incomingHeaders['x-dynatrace-parent-span-id'];
    if (incomingHeaders['uber-trace-id']) headers['uber-trace-id'] = incomingHeaders['uber-trace-id'];

    // Ensure a traceparent exists so OneAgent and downstream services will join the trace
    if (!headers['traceparent']) {
      headers['traceparent'] = ensureTraceparent(incomingHeaders || {}, payload.correlationId);
      // also set Dynatrace header to help trace correlation (value = trace id portion)
      try {
        const tpParts = headers['traceparent'].split('-');
        if (tpParts.length >= 2 && !headers['x-dynatrace-trace-id']) headers['x-dynatrace-trace-id'] = tpParts[1];
      } catch (e) {}
    }

    // Add business context headers for better Dynatrace visibility
    if (payload.companyName) headers['x-business-company'] = payload.companyName;
    if (payload.domain) headers['x-business-domain'] = payload.domain;
    if (payload.industryType) headers['x-business-industry'] = payload.industryType;
    if (payload.customerId) headers['x-business-customer-id'] = payload.customerId;
    if (payload.journeyId) headers['x-business-journey-id'] = payload.journeyId;
    if (payload.stepName) headers['x-business-step'] = payload.stepName;
    if (payload.stepIndex) headers['x-business-step-index'] = payload.stepIndex.toString();
    
    // Add customer profile info for business observability
    if (payload.customerProfile?.userId) headers['x-customer-user-id'] = payload.customerProfile.userId;
    if (payload.customerProfile?.customerTier) headers['x-customer-tier'] = payload.customerProfile.customerTier;

    journeyLogger.log(`[journey-sim] Calling ${stepName} with trace headers: traceparent=${headers['traceparent']?.substring(0, 20)}...`);
    
    const options = {
      hostname: '127.0.0.1',
      port: port,
      path: '/process',
      method: 'POST',
      headers,
      timeout: 15000  // Increased timeout to 15 seconds
    };
    
    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          // Check if response is HTML (error page) instead of JSON
          if (body.trim().startsWith('<html') || body.trim().startsWith('<!DOCTYPE')) {
            console.error(`[journey-sim] ${stepName} returned HTML error page (status ${res.statusCode}):`, body.substring(0, 200));
            
            // Record circuit breaker failure for HTML errors
            recordResult(stepName, false);
            
            // Create a fallback JSON response for HTML error pages
            const fallbackResponse = {
              status: 'failed',
              httpStatus: res.statusCode,
              error: `Service returned HTML error page (status ${res.statusCode})`,
              errorType: 'html_error_response',
              serviceName: stepName,
              timestamp: new Date().toISOString(),
              _traceInfo: {
                requestTraceparent: headers['traceparent'],
                requestTracestate: headers['tracestate'],
                responseTraceparent: res.headers['traceparent'],
                requestCorrelationId: headers['x-correlation-id']
              }
            };
            resolve(fallbackResponse);
            return;
          }

          // Try to parse as JSON
          const parsed = body ? JSON.parse(body) : {};
          // Attach HTTP status for downstream logic
          parsed.httpStatus = res.statusCode;
          // Include trace validation info
          parsed._traceInfo = {
            requestTraceparent: headers['traceparent'],
            requestTracestate: headers['tracestate'],
            responseTraceparent: res.headers['traceparent'],
            requestCorrelationId: headers['x-correlation-id']
          };
          
          // Record circuit breaker result
          const isSuccess = res.statusCode >= 200 && res.statusCode < 400;
          recordResult(stepName, isSuccess);
          
          journeyLogger.log(`[journey-sim] ${stepName} responded with status ${res.statusCode}, trace: ${headers['traceparent']?.substring(0, 20)}...`);
          
          // Record trace validation data for debugging
          if (typeof global.recordTraceValidation === 'function') {
            global.recordTraceValidation(stepName, headers, parsed);
          }
          
          resolve(parsed);
        } catch (e) {
          console.error(`[journey-sim] JSON parse error from ${stepName}:`, e.message, 'Body preview:', body.substring(0, 200));
          
          // Record circuit breaker failure
          recordResult(stepName, false);
          
          // Create a structured error response instead of rejecting
          const errorResponse = {
            status: 'failed',
            httpStatus: res.statusCode || 500,
            error: `Invalid JSON response from ${stepName}: ${e.message}`,
            errorType: 'json_parse_error',
            serviceName: stepName,
            timestamp: new Date().toISOString(),
            responsePreview: body.substring(0, 200),
            _traceInfo: {
              requestTraceparent: headers['traceparent'],
              requestTracestate: headers['tracestate'],
              responseTraceparent: res.headers['traceparent'],
              requestCorrelationId: headers['x-correlation-id']
            }
          };
          resolve(errorResponse);
        }
      });
    });
    
    req.on('error', (err) => {
      console.error(`[journey-sim] Request error to ${stepName} on port ${port}:`, err.message);
      
      // Record circuit breaker failure
      recordResult(stepName, false);
      
      // Create a structured error response instead of rejecting
      const errorResponse = {
        status: 'failed',
        httpStatus: 503,
        error: `Connection error to ${stepName}: ${err.message}`,
        errorType: 'connection_error',
        serviceName: stepName,
        timestamp: new Date().toISOString(),
        _traceInfo: {
          requestTraceparent: headers['traceparent'],
          requestTracestate: headers['tracestate'],
          requestCorrelationId: headers['x-correlation-id']
        }
      };
      resolve(errorResponse);
    });
    
    req.on('timeout', () => {
      console.error(`[journey-sim] Request timeout to ${stepName} on port ${port}`);
      req.destroy();
      
      // Record circuit breaker failure
      recordResult(stepName, false);
      
      // Create a structured error response instead of rejecting
      const errorResponse = {
        status: 'failed',
        httpStatus: 408,
        error: `Timeout calling ${stepName} on port ${port}`,
        errorType: 'timeout_error',
        serviceName: stepName,
        timestamp: new Date().toISOString(),
        _traceInfo: {
          requestTraceparent: headers['traceparent'],
          requestTracestate: headers['tracestate'],
          requestCorrelationId: headers['x-correlation-id']
        }
      };
      resolve(errorResponse);
    });
    
    const payloadString = JSON.stringify(payload);
    journeyLogger.log(`[journey-sim] Sending to ${stepName}:`, payloadString);
    req.write(payloadString);
    req.end();
  });
}

// Simulate journey
router.post('/simulate-journey', async (req, res) => {
  journeyLogger.log('[journey-sim] Route handler called');

  const requestJourney = req.body?.journey || req.body?.journeyData || req.body?.aiJourney;
  if (requestJourney && typeof requestJourney === 'object') {
    req.body.journey = {
      ...requestJourney,
      executionEngine: String(
        requestJourney.executionEngine || req.body?.executionEngine || req.body?.journeyMode || 'manual'
      ).toLowerCase(),
    };
    if (process.env.BIZOBS_DEFAULT_POOLED_EXECUTION === 'true' && !req.body.journey.executionBackend) {
      req.body.journey.executionBackend = `${req.body.journey.executionEngine}-pool`;
    }
    if (process.env.BIZOBS_DEFAULT_POOLED_EXECUTION === 'true' && !['manual-pool', 'agentic-pool'].includes(req.body.journey.executionBackend)) {
      return res.status(400).json({ success: false, error: 'This controller requires an explicit matching pooled execution backend' });
    }
  }

  // A stop-all-and-clear may be actively tearing everything down while this request
  // (e.g. one already in flight from the crash-recovery watchdog) is still executing.
  // Respect that guard here too so we don't keep spawning/reviving services — and
  // critically don't re-arm the watcher below — right through an intentional stop.
  if (global.stoppingEverything) {
    journeyLogger.log('[journey-sim] ⛔ Ignoring simulate-journey request — stoppingEverything is active');
    return res.status(409).json({ success: false, error: 'Service stop in progress — try again shortly' });
  }

  if (['manual-pool', 'agentic-pool'].includes(req.body.journey?.executionBackend)) {
    if (process.env.BIZOBS_ENABLE_WORKER_BACKEND !== 'true') {
      return res.status(503).json({ success: false, error: 'Worker backend is not enabled for this controller' });
    }
    const agenticPool = req.body.journey.executionBackend === 'agentic-pool';
    if (req.body.journey.executionEngine !== (agenticPool ? 'agentic' : 'manual')) {
      return res.status(400).json({ success: false, error: 'Execution backend and engine do not match' });
    }
    try {
      const fromLoad = req.headers['x-loadrunner-test'] === 'true' || req.body.loadRunnerTest === true;
      if (shouldRegisterPooledJourney(req.body, req.headers)) {
        if (!process.env.BIZOBS_SCHEDULER_URL) {
          return res.status(503).json({ success: false, error: 'Durable journey registration requires the scheduler' });
        }
        const registration = await registerPooledJourney({ ...req.body.journey,
          customerProfile: req.body.customerProfile || req.body.journey.customerProfile || {},
          traceMetadata: req.body.traceMetadata || req.body.journey.traceMetadata || {},
          additionalFields: req.body.additionalFields || req.body.journey.additionalFields || {},
        }, { startUrl: `http://127.0.0.1:${process.env.PORT || 8080}/api/loadrunner-service/start`,
          ratePerMinute: Number(agenticPool ? process.env.BIZOBS_AGENTIC_JOURNEY_RATE_PER_MINUTE || 1
            : process.env.BIZOBS_UI_JOURNEY_RATE_PER_MINUTE || 10) });
        return res.status(registration.statusCode).json(registration.body);
      }
      const tokenFile = agenticPool ? process.env.AGENTIC_WORKER_AUTH_TOKEN_FILE : process.env.MANUAL_WORKER_AUTH_TOKEN_FILE;
      const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim()
        : agenticPool ? process.env.AGENTIC_WORKER_AUTH_TOKEN : process.env.MANUAL_WORKER_AUTH_TOKEN;
      const execute = agenticPool ? executeAgenticJourney : executeManualJourney;
      const options = {
        workerUrl: agenticPool ? process.env.AGENTIC_WORKER_URL : process.env.MANUAL_WORKER_URL,
        authToken: token,
        journeyId: req.body.journey.journeyId || req.body.journeyId,
        correlationId: req.correlationId,
        customerProfile: req.body.customerProfile || req.body.journey.customerProfile || {},
        traceMetadata: req.body.traceMetadata || req.body.journey.traceMetadata || {},
        additionalFields: req.body.additionalFields || req.body.journey.additionalFields || {},
        incomingHeaders: req.headers,
        timeoutMs: Number(agenticPool ? process.env.WORKER_AGENTIC_JOURNEY_TIMEOUT_MS || 300000 : process.env.WORKER_JOURNEY_TIMEOUT_MS || 120000),
      };
      let result;
      if (process.env.BIZOBS_SCHEDULER_URL) {
        const schedulerToken = process.env.SCHEDULER_AUTH_TOKEN_FILE
          ? fs.readFileSync(process.env.SCHEDULER_AUTH_TOKEN_FILE, 'utf8').trim() : process.env.SCHEDULER_AUTH_TOKEN;
        const response = await fetch(new URL('/v1/journeys/execute', process.env.BIZOBS_SCHEDULER_URL), {
          method: 'POST', headers: { Authorization: `Bearer ${schedulerToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ journey: req.body.journey, journeyId: options.journeyId, correlationId: options.correlationId,
            customerProfile: options.customerProfile, traceMetadata: options.traceMetadata, additionalFields: options.additionalFields,
            traceHeaders: { traceparent: req.headers.traceparent, tracestate: req.headers.tracestate } }),
          signal: AbortSignal.timeout(agenticPool ? 315000 : 135000),
        });
        result = await response.json();
        if (!response.ok && !Object.prototype.hasOwnProperty.call(result, 'success')) throw new Error('Scheduler execution unavailable');
      } else result = await execute(req.body.journey, options);
      try {
        captureFields(req.body.journey.companyName, req.body.journey.journeyType, result.additionalFields || options.additionalFields,
          req.body.journey.steps.map(step => step.serviceName), req.body.journey.steps.map(step => step.stepName));
      } catch (error) { console.warn('[pool] Field schema capture failed:', error.message); }
      if (result.success && !fromLoad) {
        const started = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/api/loadrunner-service/start`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ journey: { ...req.body.journey,
            customerProfile: req.body.customerProfile || req.body.journey.customerProfile || {},
            traceMetadata: req.body.traceMetadata || req.body.journey.traceMetadata || {},
            additionalFields: req.body.additionalFields || req.body.journey.additionalFields || {} }, ratePerMinute: Number(agenticPool
            ? process.env.BIZOBS_AGENTIC_JOURNEY_RATE_PER_MINUTE || 1 : process.env.BIZOBS_UI_JOURNEY_RATE_PER_MINUTE || 10) }),
          signal: AbortSignal.timeout(10000),
        });
        result.continuousGeneration = { active: started.ok, ...await started.json() };
      }
      return res.status(result.success ? 200 : 422).json(result);
    } catch (error) {
      return res.status(502).json({ success: false, executionBackend: req.body.journey.executionBackend, error: error.message });
    }
  }

  // Restart auto-load watcher if it was stopped (e.g. by a stop-everything call).
  // Skip this for crash-recovery-triggered requests: those come FROM the watchdog
  // itself, so re-arming it here would silently resurrect the watcher after an
  // intentional stop raced with an in-flight recovery request, causing services to
  // keep reappearing after every "stop all" call.
  // startAutoLoadWatcher is idempotent — does nothing if already running
  const isCrashRecoveryRequest = req.headers['x-crash-recovery'] === 'true';
  if (!isCrashRecoveryRequest && process.env.BIZOBS_ENABLE_LEGACY_AUTO_LOAD === 'true' && String(process.env.BIZOBS_DISABLE_AUTO_LOAD || '').toLowerCase() !== 'true' && typeof global.startAutoLoadWatcher === 'function') {
    global.startAutoLoadWatcher();
  }
  
  // Auto-start continuous journey generator on first journey simulation
  if (process.env.BIZOBS_ENABLE_LEGACY_AUTO_LOAD === 'true' && String(process.env.BIZOBS_DISABLE_AUTO_LOAD || '').toLowerCase() !== 'true' && typeof global.startContinuousJourneyGenerator === 'function' && !global.continuousJourneyProcess) {
    journeyLogger.log('🚀 Auto-starting Continuous Journey Generator (first journey detected)');
    setTimeout(() => {
      try {
        global.startContinuousJourneyGenerator();
      } catch (error) {
        console.error('⚠️  Failed to auto-start continuous journey generator:', error.message);
      }
    }, 2000); // Wait 2 seconds after first journey completes
  }
  
  try {
    const { 
      journeyId = `journey_${Date.now()}`, 
      customerId = `customer_${Date.now()}`,
      chained = true,
      thinkTimeMs = 250,
      errorSimulationEnabled: _errorSimFlag = false
    } = req.body || {};
    
    // v2.6.6: Force-disable legacy error simulation. Error injection is now EXCLUSIVELY
    // handled by the feature flag system in dynamic-step-service.cjs.
    const errorSimulationEnabled = false;
    
    const correlationId = req.correlationId;
    
    // Extract step data with serviceName support
    let stepData = [];
    
    try {
      // Check multiple possible payload structures
      let stepsArray = null;
      
      journeyLogger.log('[journey-sim] Checking payload structure. req.body.journey:', !!req.body.journey);
      journeyLogger.log('[journey-sim] req.body.journey.steps:', !!req.body.journey?.steps);
      journeyLogger.log('[journey-sim] req.body.steps:', !!req.body.steps);
      journeyLogger.log('[journey-sim] req.body.aiJourney:', !!req.body.aiJourney);
      journeyLogger.log('[journey-sim] req.body.aiJourney.steps:', !!req.body.aiJourney?.steps);
      
      // Priority order: journey.steps, top-level steps, aiJourney.steps
      if (req.body.journey?.steps && Array.isArray(req.body.journey.steps)) {
        stepsArray = req.body.journey.steps;
        journeyLogger.log('[journey-sim] Using journey.steps structure');
      } else if (req.body.steps && Array.isArray(req.body.steps)) {
        stepsArray = req.body.steps;
        journeyLogger.log('[journey-sim] Using top-level steps structure');
      } else if (req.body.aiJourney?.steps && Array.isArray(req.body.aiJourney.steps)) {
        stepsArray = req.body.aiJourney.steps;
        journeyLogger.log('[journey-sim] Using aiJourney.steps structure');
      }
      
      if (stepsArray) {
        journeyLogger.log('[journey-sim] Raw stepsArray:', JSON.stringify(stepsArray, null, 2));
        stepData = stepsArray.map(step => {
          journeyLogger.log('[journey-sim] Processing step:', JSON.stringify(step, null, 2));
          // Extract step name from various AI response formats
          const stepName = step.stepName || step.name || step.step || step.title || 'UnknownStep';
          
          // Generate dynamic service name based on AI response details
          let serviceName = step.serviceName;
          if (!serviceName) {
            // Try to extract service name from description, action, or other fields
            const description = step.description || step.action || step.summary || '';
            const category = step.category || step.type || step.phase || '';
            
            // Create intelligent service name based on available data
            serviceName = generateDynamicServiceName(stepName, description, category, step);
            serviceName = getServiceNameFromStep(serviceName, { description, category });
          }
          // NOTE: when the step JSON already supplies a serviceName (the normal case for
          // Copilot-generated journeys), it is trusted as-is and NOT reprocessed here.
          // Re-running an already-valid name (e.g. one ending in "_AgenticAI") through
          // getServiceNameFromStep used to fail its "already a proper name" check and fall
          // into the category-based rebuild branch, corrupting the name (e.g. appending a
          // second category-derived suffix) and causing duplicate/mismatched service spawns.
          
          const extractedStep = {
            stepName,
            serviceName,
            description: step.description || '',
            category: step.category || step.type || '',
            estimatedDuration: step.estimatedDuration,
            businessRationale: step.businessRationale,
            timestamp: step.timestamp,
            duration: step.duration,
            substeps: step.substeps,
            originalStep: step // Keep original for reference
          };
          journeyLogger.log('[journey-sim] Extracted step data:', JSON.stringify(extractedStep, null, 2));
          return extractedStep;
        });
        journeyLogger.log('[journey-sim] Extracted dynamic stepData:', stepData);
      } else {
        stepData = DEFAULT_JOURNEY_STEPS.map(name => ({ 
          stepName: name, 
          serviceName: null,
          description: '',
          category: ''
        }));
        journeyLogger.log('[journey-sim] Using default steps');
      }
    } catch (error) {
      console.error('[journey-sim] Error extracting step data:', error.message);
      stepData = DEFAULT_JOURNEY_STEPS.map(name => ({ stepName: name, serviceName: null }));
    }
    
    // Extract tracing headers once at the beginning for use throughout the journey
    const tracingHeaders = extractTracingHeaders(req);
    
    // Ensure stepData is valid and consistently sized for journey orchestration.
    const stepCountBeforeNormalization = Array.isArray(stepData) ? stepData.length : 0;
    stepData = normalizeJourneyStepCount(stepData, {
      industryType: req.body?.journey?.industryType || req.body?.industryType || 'general',
      companyName: req.body?.journey?.companyName || req.body?.companyName,
      journeyType: req.body?.journey?.journeyType,
      executionEngine: req.body?.journey?.executionEngine || 'manual',
    });
    if (stepCountBeforeNormalization !== stepData.length) {
      journeyLogger.log(`[journey-sim] Normalized step count: ${stepCountBeforeNormalization} -> ${stepData.length}`);
    }
    
    // Extract company context and all business analytics details
    const currentPayload = {
      journeyId: req.body.journey?.journeyId || journeyId,
      customerId,
      correlationId,
      startTime: new Date().toISOString(),
      companyName: req.body.journey?.companyName || req.body.companyName || 'DefaultCompany',
      domain: req.body.journey?.domain || req.body.domain || 'default.com',
      industryType: req.body.journey?.industryType || req.body.industryType || 'general',
      journeyType: req.body.journey?.journeyType || req.body.journeyType || req.body.journey?.description || req.body.description || 'customer_journey',
      additionalFields: req.body.journey?.additionalFields || req.body.additionalFields || null,
      customerProfile: req.body.journey?.customerProfile || req.body.customerProfile || null,
      traceMetadata: req.body.journey?.traceMetadata || req.body.traceMetadata || null,
      sources: req.body.journey?.sources || req.body.sources || [],
      provider: req.body.journey?.provider || req.body.provider || 'unknown',
      steps: req.body.journey?.steps || req.body.steps || []
    };
    
    // Debug logging for additionalFields extraction
    journeyLogger.log('[journey-sim] ADDITIONALFIELDS DEBUG:', {
      'req.body.additionalFields': req.body.additionalFields,
      'req.body.journey?.additionalFields': req.body.journey?.additionalFields,
      'currentPayload.additionalFields (before simplify)': currentPayload.additionalFields
    });
    
    // Convert arrays to single values for realistic customer journeys
    function simplifyFieldArrays(obj) {
      if (!obj || typeof obj !== 'object') return {};
      
      const simplified = {};
      Object.keys(obj).forEach(key => {
        const value = obj[key];
        if (Array.isArray(value) && value.length > 0) {
          // For realistic customer journeys, pick ONE item instead of arrays
          const randomIndex = Math.floor(Math.random() * value.length);
          simplified[key] = value[randomIndex];
        } else if (value !== null && value !== undefined && typeof value === 'object') {
          // Recursively simplify nested objects
          simplified[key] = simplifyFieldArrays(value);
        } else if (value !== null && value !== undefined) {
          // Keep non-null, non-undefined values as-is
          simplified[key] = value;
        }
      });
      return simplified;
    }
    
    // STEP 1: PRESERVE EXISTING RICH CONTEXT - Don't overwrite AI-generated fields
    // Ensure we have proper objects even if input is null
    currentPayload.additionalFields = currentPayload.additionalFields || {};
    currentPayload.customerProfile = currentPayload.customerProfile || {};
    currentPayload.traceMetadata = currentPayload.traceMetadata || {};
    
    // Only enhance additionalFields if they are truly empty (preserve rich AI context)
    const hasRichContext = currentPayload.additionalFields && Object.keys(currentPayload.additionalFields).length > 10;
    if (!hasRichContext) {
      journeyLogger.log('[journey-sim] No rich context found, generating basic fields');
      currentPayload.additionalFields = generateAdditionalFields(currentPayload.additionalFields, currentPayload.companyName, 0);
    } else {
      journeyLogger.log('[journey-sim] Rich context detected, preserving AI-generated fields:', Object.keys(currentPayload.additionalFields).length);
    }
    
    // STEP 2: SIMPLIFICATION - Only convert arrays to single values (preserve single values)
    currentPayload.additionalFields = simplifyFieldArrays(currentPayload.additionalFields);
    currentPayload.customerProfile = simplifyFieldArrays(currentPayload.customerProfile);
    if (currentPayload.traceMetadata.businessContext) {
      currentPayload.traceMetadata.businessContext = simplifyFieldArrays(currentPayload.traceMetadata.businessContext);
    }
    
    // Debug logging after enhancement and simplification
    journeyLogger.log('[journey-sim] AFTER ENHANCEMENT AND SIMPLIFICATION:', {
      'currentPayload.additionalFields': currentPayload.additionalFields,
      'currentPayload.customerProfile': currentPayload.customerProfile,
      'currentPayload.traceMetadata': currentPayload.traceMetadata
    });
    
    journeyLogger.log(`[journey-sim] Simplified additionalFields:`, currentPayload.additionalFields);
    journeyLogger.log(`[journey-sim] Company: ${currentPayload.companyName}, Domain: ${currentPayload.domain}`);

    // ── Duplicate journey detection (opt-in) ────────────────────────────────
    // Default behavior allows relaunching the same journey configuration.
    // Set ENABLE_STRICT_DUPLICATE_BLOCK=true to re-enable strict blocking.
    const strictDuplicateBlockEnabled = String(process.env.ENABLE_STRICT_DUPLICATE_BLOCK || '').toLowerCase() === 'true';
    if (strictDuplicateBlockEnabled) {
      const incomingCompany = String(currentPayload.companyName || '').trim().toLowerCase();
      const incomingSteps = stepData
        .map(s => String(s.stepName || '').trim().toLowerCase())
        .filter(Boolean)
        .sort();

      if (incomingSteps.length > 0 && incomingCompany) {
        const meta = getChildServiceMeta();
        const running = getChildServices();

        // Gather all step names that are currently running for this company
        const runningStepsForCompany = Object.entries(meta)
          .filter(([svcKey, m]) => {
            const alive = running[svcKey] && !running[svcKey].killed && running[svcKey].exitCode === null;
            return alive && String(m.companyName || '').trim().toLowerCase() === incomingCompany;
          })
          .map(([, m]) => String(m.stepName || '').trim().toLowerCase())
          .filter(Boolean)
          .sort();

        // Deduplicate (same step can map to one running service)
        const uniqueRunning = [...new Set(runningStepsForCompany)].sort();
        const uniqueIncoming = [...new Set(incomingSteps)].sort();

        if (uniqueRunning.length > 0 && uniqueIncoming.length === uniqueRunning.length &&
            uniqueIncoming.every((s, i) => s === uniqueRunning[i])) {
          console.warn(`[journey-sim] ⚠️  Duplicate journey blocked for ${currentPayload.companyName} — identical steps already running`);
          return res.status(409).json({
            ok: false,
            duplicate: true,
            error: `A journey for "${currentPayload.companyName}" with identical steps is already running.`,
            hint: `Stop the existing journey first, or navigate to the running topology.`,
            runningSteps: uniqueRunning,
            navigateTo: `/services?company=${encodeURIComponent(currentPayload.companyName)}`
          });
        }
      }
    }
    // ────────────────────────────────────────────────────────────────────────

    // Start services with company context including journey detail
    const journeyDetail = generateJourneyDetail(currentPayload, stepData);
    const companyContext = {
      companyName: currentPayload.companyName,
      domain: currentPayload.domain,
      industryType: currentPayload.industryType,
      journeyType: currentPayload.journeyType,
      createdByUserEmail: String(req.headers['x-user-email'] || req.body?.userEmail || '').trim().toLowerCase(),
      createdByUserName: String(req.headers['x-user-name'] || req.body?.userName || '').trim(),
      journeyDetail: journeyDetail
    };

    // ════════════════════════════════════════════════════════════════════════
    // EXECUTION ENGINE ROUTING: AGENTIC vs MANUAL
    // ════════════════════════════════════════════════════════════════════════
    const executionEngine = req.body.journey?.executionEngine || 'manual';
    journeyLogger.log(`[journey-sim] 🚀 Routing journey execution: ${executionEngine.toUpperCase()}`);

    if (executionEngine === 'agentic') {
      journeyLogger.log('[journey-sim] 🤖 Executing journey with JSON-defined agentic child services');

      try {
        const journeyDefinition = {
          ...req.body.journey,
          journeyId: currentPayload.journeyId,
          journeyName: req.body.journey?.journeyName || req.body.journey?.journeyType || currentPayload.journeyType,
        };

        if (stepData.length === 0) {
          throw new Error('Agentic journey has no steps to execute');
        }

        // Pre-start every step's service and build a port map BEFORE calling anything,
        // so the first step can call the second directly, the second can call the third, etc.
        // (mirrors the manual/Node servicePortMap pattern) instead of this orchestrator
        // calling every step itself — that's what gave AI journeys a star topology
        // (everything connects to bizobs) instead of a real A -> B -> C Smartscape chain.
        //
        // Spawned in parallel rather than one-at-a-time: each agentic (Python/LangGraph)
        // service can take up to ~30s to cold-start and pass its readiness check, so
        // sequentially awaiting N steps could take up to N * 30s — comfortably exceeding
        // the client's request timeout even though every service eventually starts fine.
        // Running them concurrently caps worst-case spawn time at ~30s (the slowest step)
        // instead of the sum of all steps. Ports are allocated safely under concurrency
        // (see PortManager.pendingAllocations), so this is safe for distinct step services.
        const agenticServicePortMap = {};
        const stepStartResults = await Promise.all(stepData.map(async (step) => {
          const stepPort = await ensureServiceRunning(step.stepName, {
            ...companyContext,
            serviceName: step.serviceName,
            stepName: step.stepName,
            description: step.description,
            category: step.category,
            journeyName: journeyDefinition.journeyName,
            runtime: 'python-langgraph',
          });
          return { step, stepPort };
        }));
        for (const { step, stepPort } of stepStartResults) {
          if (!stepPort) {
            throw new Error(`Agentic child service did not start for ${step.stepName}`);
          }
          agenticServicePortMap[step.stepName] = stepPort;
          if (step.serviceName) agenticServicePortMap[step.serviceName] = stepPort;
        }

        const firstStep = stepData[0];
        const firstPort = agenticServicePortMap[firstStep.serviceName] || agenticServicePortMap[firstStep.stepName];

        const traceHeaders = { 'x-correlation-id': correlationId };
        propagation.inject(context.active(), traceHeaders);
        // Same path as manual/Node services ('/process') so OneAgent's HTTP business-event
        // capture rule (path STARTS_WITH "/process") captures agentic traffic directly
        // from the trace, matching manual journeys instead of needing a separate route.
        const pythonResponse = await fetch(`http://127.0.0.1:${firstPort}/process`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...traceHeaders,
          },
          body: JSON.stringify({
            journey: journeyDefinition,
            step: firstStep.originalStep || firstStep,
            traceMetadata: currentPayload.traceMetadata || {},
            customerProfile: currentPayload.customerProfile || {},
            additionalFields: currentPayload.additionalFields || {},
            steps: stepData.map(s => s.originalStep || s),
            stepIndex: 0,
            servicePortMap: agenticServicePortMap,
            previousResults: {},
            correlationId,
          })
        });

        if (!pythonResponse.ok) {
          const bodyText = await pythonResponse.text();
          throw new Error(`Agentic child service for ${firstStep.stepName} returned ${pythonResponse.status}: ${bodyText}`);
        }

        // Each step nests the next one under `.next` (mirrors manual journeys' response.next);
        // flatten that chain back into a flat stepResults array for the existing API contract.
        const stepResults = [];
        let cursor = await pythonResponse.json();
        while (cursor) {
          const { next: nextResult, ...ownResult } = cursor;
          stepResults.push(ownResult);
          cursor = nextResult || null;
        }

        // Trigger bounded continuous agentic load (2 journeys per minute)
        startAgenticJourneyLoad(
          journeyDefinition,
          currentPayload.customerProfile || {},
          currentPayload.additionalFields || {},
          { correlationId, ...(currentPayload.traceMetadata || {}) }
        );

        res.json({
          success: true,
          journey: {
            journeyId,
            customerId,
            correlationId,
            executionEngine: 'agentic',
            journeyType: journeyDefinition.journeyType,
            journeyName: journeyDefinition.journeyName,
            status: 'completed',
            stepResults,
            stepsCompleted: stepResults.length,
            stepsSuccessful: stepResults.filter(result => result.status === 'success').length,
            stepsFailed: stepResults.filter(result => result.status === 'error').length,
            additionalFields: generateAdditionalFields(currentPayload.additionalFields, currentPayload.companyName, 0),
            customerProfile: generateCustomerProfile(currentPayload.customerProfile, currentPayload.companyName, 0),
            traceMetadata: generateTraceMetadata(currentPayload.traceMetadata, correlationId, 0),
          },
          continuousGeneration: { active: true, reason: 'agentic_bounded_load_loop' }
        });
        return;
      } catch (err) {
        console.error(`[journey-sim] ❌ Agentic execution failed: ${err.message}`);
        res.status(500).json({
          success: false,
          error: `Agentic journey execution failed: ${err.message}`,
          executionEngine: 'agentic'
        });
        return;
      }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // MANUAL PATH: Node.js child processes execute journey (existing logic)
    // ──────────────────────────────────────────────────────────────────────────
    journeyLogger.log(`[journey-sim] ⚙️  Executing journey with Node.js services (traditional, familiar)`);
    
    // Compute per-step error plans based on customer profile, with optional hints from the journey JSON
    // 🔧 ARCHITECTURAL IMPROVEMENT: Use error configuration from journey data (Step 3 processing)
    // instead of runtime decisions based on UI toggle state
    const errorPlannedSteps = stepData.map(s => {
      journeyLogger.log(`[journey-sim] Processing step: ${s.stepName}, hasError from journey data: ${s.originalStep?.hasError}, errorHint: ${s.originalStep?.errorHint || 'none'}, errorSimulationEnabled: ${errorSimulationEnabled}`);
      
      // Use error configuration embedded in journey data by Step 3 processing
      const hasErrorFromJourneyData = s.originalStep?.hasError === true;
      const errorHintFromJourneyData = s.originalStep?.errorHint;
      
      if (hasErrorFromJourneyData) {
        journeyLogger.log(`[journey-sim] 🔴 Error configured for step: ${s.stepName} (from Step 3 journey processing)`);
        
        // Use journey data error configuration with customer-specific error profiles as fallback
        let plan = computeCustomerError(currentPayload.companyName, s.stepName);
        
        // Apply error configuration from journey data
        plan = {
          hasError: true,
          errorType: plan.errorType || 'service_unavailable',
          httpStatus: plan.httpStatus || 500,
          errorMessage: errorHintFromJourneyData || generateErrorMessage(plan.errorType || 'service_unavailable', s.stepName),
          retryable: ![400, 404, 422].includes(Number(plan.httpStatus || 500)),
          severity: Number(plan.httpStatus || 500) >= 500 ? 'critical' : Number(plan.httpStatus || 500) >= 400 ? 'warning' : 'info'
        };
        
        return { ...s, ...plan };
      } else if (errorSimulationEnabled) {
        // 🔧 Runtime error injection: When errorSimulationEnabled is true (e.g. from LoadRunner),
        // use computeCustomerError to probabilistically inject errors even without journey data hints
        let plan = computeCustomerError(currentPayload.companyName, s.stepName);
        if (plan.hasError) {
          journeyLogger.log(`[journey-sim] 🔴 Runtime error injected for step: ${s.stepName} (errorSimulationEnabled=true, type: ${plan.errorType}, status: ${plan.httpStatus})`);
          return { ...s, ...plan };
        }
        return { ...s, hasError: false };
      } else {
        // Check if this service has active chaos (feature flags with errors_per_transaction > 0)
        // Resolve the actual service name the same way service-manager does
        const svcFlags = global.serviceFeatureFlags || {};
        const companyClean = (currentPayload.companyName || '').replace(/[^a-zA-Z0-9]/g, '');
        
        // Build candidate service names to check against chaos flags
        const baseSvcName = s.serviceName || `${s.stepName}Service`;
        const candidateKeys = [
          `${baseSvcName}-${companyClean}`,
          `${s.stepName}Service-${companyClean}`,
          `${s.stepName}-${companyClean}`,
          baseSvcName,
          s.stepName
        ];
        
        let chaosFlags = null;
        for (const key of candidateKeys) {
          if (svcFlags[key] && svcFlags[key].errors_per_transaction > 0) {
            chaosFlags = svcFlags[key];
            journeyLogger.log(`[journey-sim] 🎯 Chaos flag match: step=${s.stepName} matched key=${key}`);
            break;
          }
        }
        
        // Fuzzy: check if any key for this company contains context matching this step
        if (!chaosFlags) {
          const stepLower = s.stepName.toLowerCase();
          for (const [key, flags] of Object.entries(svcFlags)) {
            if (key.toLowerCase().endsWith(`-${companyClean.toLowerCase()}`) && flags.errors_per_transaction > 0) {
              const svcPart = key.split('-').slice(0, -1).join('-').toLowerCase().replace('service', '');
              if (svcPart.includes(stepLower) || stepLower.includes(svcPart)) {
                chaosFlags = flags;
                journeyLogger.log(`[journey-sim] 🎯 Chaos flag fuzzy match: step=${s.stepName} matched key=${key}`);
                break;
              }
            }
          }
        }
        
        const chaosRate = chaosFlags?.errors_per_transaction || 0;
        
        if (chaosRate > 0 && Math.random() < chaosRate) {
          const errorType = chaosFlags?.error_type || 'service_unavailable';
          const httpStatus = chaosFlags?.http_error_code || 500;
          journeyLogger.log(`[journey-sim] 🔴 Chaos active for step: ${s.stepName} (errors_per_transaction=${chaosRate}, type=${errorType}) — setting hasError=true in payload`);
          return {
            ...s,
            chaosManagedByService: true,
            hasError: true,
            errorType,
            httpStatus,
            errorMessage: generateErrorMessage(errorType, s.stepName),
            retryable: ![400, 404, 422].includes(Number(httpStatus)),
            severity: Number(httpStatus) >= 500 ? 'critical' : Number(httpStatus) >= 400 ? 'warning' : 'info'
          };
        }
        
        journeyLogger.log(`[journey-sim] ✅ Success configured for step: ${s.stepName} (from Step 3 journey processing${chaosRate > 0 ? `, chaos=${chaosRate} but passed this time` : ''})`);
        return { ...s, hasError: false };
      }
    });

    // Multi-tenant: Services keep running, no cleanup on journey start
    journeyLogger.log(`[journey-sim] ✅ Services will continue running for ${companyContext.companyName} (multi-tenant mode)`);

    // Pre-start ALL services and build a port map so services can call each other directly
    // without needing to call back to the main server (eliminates noisy ensure-service spans
    // from distributed traces, giving clean Service A → Service B → Service C chains)
    const servicePortMap = {};
    for (const stepInfo of errorPlannedSteps) {
      const { stepName, serviceName, description, category } = stepInfo;
      const port = await ensureServiceRunning(stepName, { 
        ...companyContext, 
        stepName, 
        serviceName,
        description,
        category,
        type: category
      });
      // Map both step name and service name to the port for easy lookup
      const resolvedServiceName = serviceName || getServiceNameFromStep(stepName);
      if (port) {
        servicePortMap[stepName] = port;
        if (resolvedServiceName) servicePortMap[resolvedServiceName] = port;
      }
    }
    journeyLogger.log(`[journey-sim] 🗺️  Service port map:`, JSON.stringify(servicePortMap));

    await new Promise(resolve => setTimeout(resolve, 5000));  // Wait for services to fully start

    const journeyResults = [];
    const normalizeJourneyStepResult = (result, stepName) => {
      if (!result || typeof result !== 'object') return result;

      const normalized = { ...result };
      const additionalFields = (normalized.additionalFields && typeof normalized.additionalFields === 'object')
        ? { ...normalized.additionalFields }
        : {};
      const semanticFault = (normalized.semanticFault && typeof normalized.semanticFault === 'object')
        ? normalized.semanticFault
        : null;
      const semanticType = String(semanticFault?.type || additionalFields.semanticFaultType || '').trim();

      if (!semanticType) {
        return normalized;
      }

      const semanticStatus = Number(
        normalized.httpStatus
        || additionalFields.semanticFaultHttpStatus
        || additionalFields.httpStatus
        || 409
      );
      const semanticMessage = String(
        additionalFields.errorMessage
        || normalized.errorMessage
        || normalized.error
        || `Business fault detected during ${stepName}`
      ).trim();
      const semanticSeverity = semanticStatus >= 500 ? 'critical' : 'warning';

      normalized.status = 'failed';
      normalized.httpStatus = semanticStatus;
      normalized.errorType = semanticType;
      normalized.errorMessage = semanticMessage;
      if (!normalized.error || String(normalized.error).includes('Service unavailable')) {
        normalized.error = semanticMessage;
      }
      normalized.retryable = ![400, 404, 409, 422].includes(semanticStatus);
      normalized.severity = semanticSeverity;
      normalized.additionalFields = {
        ...additionalFields,
        errorType: semanticType,
        errorMessage: semanticMessage,
        httpStatus: semanticStatus,
        errorSeverity: semanticSeverity,
      };

      if (!semanticFault) {
        normalized.semanticFault = {
          type: semanticType,
          field: additionalFields.semanticFaultField || null,
          value: additionalFields.semanticFaultValue ?? null,
          businessImpact: additionalFields.semanticFaultBusinessImpact || null,
        };
      }

      return normalized;
    };
    
    if (chained) {
      const first = stepData[0];
      if (!first) {
        throw new Error('No steps available for chained execution');
      }
      
      // Ensure first service is up with correct company context
      const firstPort = await ensureServiceRunning(first.stepName, { ...companyContext, stepName: first.stepName, serviceName: first.serviceName }); // Handle both old and new format
      const actualServiceName = first.serviceName || getServiceNameFromStep(first.stepName);
      
      // Guard against port exhaustion — if no port was allocated, fail gracefully
      if (!firstPort) {
        throw new Error(`Service ${actualServiceName} could not start: no available ports (port exhaustion). Try stopping unused services first.`);
      }
      
      journeyLogger.log(`[journey-sim] [chained] Calling first service ${actualServiceName} on port ${firstPort}`);
      
      // Create step-specific payload for chained execution - ONLY include current step data
      const firstStepInfo = errorPlannedSteps[0];
      const chainedPayload = {
        // Journey metadata
        journeyId: currentPayload.journeyId,
        customerId: currentPayload.customerId,
        correlationId: currentPayload.correlationId,
        startTime: currentPayload.startTime,
        companyName: currentPayload.companyName,
        domain: currentPayload.domain,
        industryType: currentPayload.industryType,
        journeyType: currentPayload.journeyType,
        serviceName: actualServiceName,
        
        // Current step specific data ONLY
        stepName: first.stepName,
        stepIndex: 1,
        totalSteps: stepData.length,
        stepDescription: firstStepInfo.description || '',
        stepCategory: firstStepInfo.category || '',
        
        // Add Copilot duration fields for OneAgent capture
        estimatedDuration: firstStepInfo.estimatedDuration,
        businessRationale: firstStepInfo.businessRationale,
        substeps: firstStepInfo.substeps,
        estimatedDurationMs: firstStepInfo.estimatedDuration ? firstStepInfo.estimatedDuration * 60 * 1000 : null,
        
        // CRITICAL: Full steps array for service-to-service chaining
        steps: stepData,
        
        // Pre-computed port map for direct service-to-service calls
        // Eliminates need for each service to call back to main server
        servicePortMap,
        
        // Chain configuration
        thinkTimeMs,
        isChained: true,
        nextStepName: stepData.length > 1 ? stepData[1].stepName : null,
        nextStepService: stepData.length > 1 ? stepData[1].serviceName : null,
        
        // Current step's substeps
        subSteps: firstStepInfo.originalStep?.subSteps || firstStepInfo.substeps || [],
        
        // Error configuration for first step
        chaosManagedByService: firstStepInfo.chaosManagedByService === true,
        hasError: firstStepInfo.hasError,
        errorType: firstStepInfo.errorType,
        errorMessage: firstStepInfo.errorMessage,
        httpStatus: firstStepInfo.httpStatus,
        retryable: firstStepInfo.retryable,
        severity: firstStepInfo.severity,
        
        // Include full customer/business context in each trace
        // 🔑 Merge hasError + error details INTO additionalFields so OneAgent bizevent capture includes them
        additionalFields: {
          ...(currentPayload.additionalFields || {}),
          hasError: firstStepInfo.hasError === true,
          ...(firstStepInfo.hasError === true ? {
            errorType: firstStepInfo.errorType || 'unknown',
            errorMessage: firstStepInfo.errorMessage || '',
            httpStatus: firstStepInfo.httpStatus || 500,
            errorSeverity: firstStepInfo.severity || (firstStepInfo.httpStatus >= 500 ? 'critical' : 'warning')
          } : {})
        },
        customerProfile: currentPayload.customerProfile || {},
        traceMetadata: currentPayload.traceMetadata || {},
        sources: currentPayload.sources || [],
        provider: currentPayload.provider || 'unknown'
      };
      
      journeyLogger.log(`[journey-sim] [chained] Step-specific payload for first service:`, JSON.stringify(chainedPayload, null, 2));
      
      const chainedResult = await callDynamicService(first.stepName, firstPort, chainedPayload, { 'x-correlation-id': correlationId, ...tracingHeaders });
      
      if (chainedResult) {
        const normalizedChainedResult = normalizeJourneyStepResult(chainedResult, first.stepName);
        journeyResults.push({
          ...normalizedChainedResult,
          stepNumber: 1,
          serviceName: actualServiceName
        });
      }
    } else {
      for (let i = 0; i < stepData.length; i++) {
        const stepInfo = errorPlannedSteps[i];
        if (!stepInfo) {
          console.error(`[journey-sim] Step ${i} is undefined, skipping`);
          continue;
        }
        
        const { stepName, serviceName: payloadServiceName } = stepInfo;
        if (!stepName) {
          console.error(`[journey-sim] Step ${i} has no stepName, skipping`);
          continue;
        }
        
        const serviceName = payloadServiceName || getServiceNameFromStep(stepName);
        // Ensure service is up with correct company context prior to call
        const servicePort = await ensureServiceRunning(stepName, { ...companyContext, stepName, serviceName });
        
        // Guard against port exhaustion — if no port was allocated, fail the step gracefully
        if (!servicePort) {
          console.error(`[journey-sim] ❌ Step ${i + 1}: No port available for ${serviceName} (port exhaustion)`);
          journeyResults.push({
            stepNumber: i + 1,
            stepName,
            serviceName,
            status: 'failed',
            httpStatus: 503,
            error: `Service ${serviceName} could not start: no available ports`,
            errorType: 'port_exhaustion'
          });
          await new Promise(resolve => setTimeout(resolve, thinkTimeMs));
          continue;
        }
        
        try {
          // Create step-specific payload with ONLY current step data
          const stepPayload = {
            // Journey metadata
            journeyId: currentPayload.journeyId,
            customerId: currentPayload.customerId,
            correlationId: currentPayload.correlationId,
            startTime: currentPayload.startTime,
            companyName: currentPayload.companyName,
            domain: currentPayload.domain,
            journeyType: currentPayload.journeyType,
            industryType: currentPayload.industryType,
            serviceName,
            
            // Current step specific data ONLY
            stepName,
            stepIndex: i + 1,
            totalSteps: stepData.length,
            stepDescription: stepInfo.description || '',
            stepCategory: stepInfo.category || '',
            
            // Add Copilot duration fields for OneAgent capture
            estimatedDuration: stepInfo.estimatedDuration,
            businessRationale: stepInfo.businessRationale,
            substeps: stepInfo.substeps,
            estimatedDurationMs: stepInfo.estimatedDuration ? stepInfo.estimatedDuration * 60 * 1000 : null,
            
            // Current step's substeps if available
            subSteps: stepInfo.originalStep?.subSteps || stepInfo.substeps || [],
            
            // Error configuration for current step only
            chaosManagedByService: stepInfo.chaosManagedByService === true,
            hasError: stepInfo.hasError,
            errorType: stepInfo.errorType,
            errorMessage: stepInfo.errorMessage,
            httpStatus: stepInfo.httpStatus,
            retryable: stepInfo.retryable,
            severity: stepInfo.severity,
            
            // Include full customer/business context in each trace
            // 🔑 Merge hasError + error details INTO additionalFields so OneAgent bizevent capture includes them
            additionalFields: {
              ...(currentPayload.additionalFields || {}),
              hasError: stepInfo.hasError === true,
              ...(stepInfo.hasError === true ? {
                errorType: stepInfo.errorType || 'unknown',
                errorMessage: stepInfo.errorMessage || '',
                httpStatus: stepInfo.httpStatus || 500,
                errorSeverity: stepInfo.severity || (stepInfo.httpStatus >= 500 ? 'critical' : 'warning')
              } : {})
            },
            customerProfile: currentPayload.customerProfile || {},
            traceMetadata: currentPayload.traceMetadata || {},
            sources: currentPayload.sources || [],
            provider: currentPayload.provider || 'unknown'
          };

          const stepResult = await callDynamicService(stepName, servicePort, stepPayload, { 'x-correlation-id': correlationId, ...tracingHeaders });
          const normalizedStepResult = normalizeJourneyStepResult(stepResult, stepName);
          
          const isFailed = normalizedStepResult?.status === 'failed' || (normalizedStepResult?.httpStatus && normalizedStepResult.httpStatus >= 400);
          journeyResults.push({
            ...normalizedStepResult,
            stepNumber: i + 1,
            stepName,
            serviceName,
            status: isFailed ? 'failed' : (normalizedStepResult?.status || 'completed')
          });
          
          journeyLogger.log(`[journey-sim] ✅ Step ${i + 1}: ${serviceName}`);
        } catch (error) {
          console.error(`[journey-sim] ❌ Step ${i + 1} failed: ${error.message}`);
          journeyResults.push({
            stepNumber: i + 1,
            stepName,
            serviceName,
            status: 'failed',
            error: error.message
          });
        }
        
        await new Promise(resolve => setTimeout(resolve, thinkTimeMs));
      }
    }
    
    const journeyComplete = {
      journeyId,
      customerId,
      correlationId,
      status: 'completed',
      totalSteps: stepData.length,
      completedSteps: journeyResults.filter(r => r.status !== 'failed').length,
      stepNames: stepData.map(s => s.stepName),
      steps: journeyResults,
      additionalFields: generateAdditionalFields(currentPayload.additionalFields, currentPayload.companyName, 0),
      customerProfile: generateCustomerProfile(currentPayload.customerProfile, currentPayload.companyName, 0),
      traceMetadata: generateTraceMetadata(currentPayload.traceMetadata, correlationId, 0),
      sources: currentPayload.sources,
      provider: currentPayload.provider
    };
    
    // Start the UI journey load only once per company/journey. Generated load
    // requests carry x-loadrunner-test and are excluded to prevent recursion.
    // Check for LoadRunner headers to prevent infinite spawning loop
    const isFromLoadRunner = req.headers['x-loadrunner-test'] === 'true' ||
                             req.headers['x-lr-scenario'] || 
             req.headers['x-agentic-load'] === 'true' ||
             req.headers['x-auto-load'] === 'true' ||
             req.body.loadRunnerTriggered === true ||
             req.body.loadRunnerTest === true;
    
    let continuousGeneration = { active: false, reason: 'called_from_loadrunner' };

    if (!isFromLoadRunner) {
      const loadJourney = {
        ...(req.body.journey || {}),
        companyName: currentPayload.companyName,
        domain: currentPayload.domain,
        industryType: currentPayload.industryType,
        journeyType: currentPayload.journeyType,
        executionEngine,
          steps: stepData.map(step => ({
          ...(step.originalStep || {}),
          stepName: step.stepName,
          serviceName: step.serviceName,
          description: step.description,
          category: step.category,
          estimatedDuration: step.estimatedDuration,
          businessRationale: step.businessRationale,
          substeps: step.substeps
        }))
      };
      try {
        const loadResponse = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/api/loadrunner-service/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-ui-autoload': 'true' },
          body: JSON.stringify({
            journey: loadJourney,
            ratePerMinute: executionEngine === 'agentic'
              ? Number(process.env.BIZOBS_AGENTIC_JOURNEY_RATE_PER_MINUTE || 1)
              : Number(process.env.BIZOBS_UI_JOURNEY_RATE_PER_MINUTE || 10)
          })
        });
        const loadResult = await loadResponse.json();
        continuousGeneration = { active: loadResponse.ok, ...loadResult };
        journeyLogger.log(`[journey-sim] UI LoadRunner ${loadResponse.ok ? 'started' : 'failed'}: ${JSON.stringify(loadResult)}`);
      } catch (loadError) {
        continuousGeneration = { active: false, reason: 'loadrunner_start_failed', error: loadError.message };
        console.warn(`[journey-sim] UI LoadRunner start failed: ${loadError.message}`);
      }
    } else {
      journeyLogger.log(`[journey-sim] ℹ️  Skipping LoadRunner auto-start (called from LoadRunner)`);
    }
    
    // Record transaction for volume-based chaos triggering
    try {
      recordTransaction(1);
      journeyLogger.log('[journey-sim] 📊 Transaction recorded for volume-based chaos triggering');
    } catch (recordErr) {
      console.error('[journey-sim] ⚠️  Failed to record transaction (non-fatal):', recordErr.message);
    }
    
    // Capture field schema to field repository for Ollama AI tiles
    try {
      captureFields(
        currentPayload.companyName,
        currentPayload.journeyType,
        journeyComplete.additionalFields,
        stepData.map(s => s.serviceName).filter(Boolean),
        stepData.map(s => s.stepName).filter(Boolean)
      );
    } catch (captureErr) {
      console.warn('[journey-sim] ⚠️  Field repo capture failed (non-fatal):', captureErr.message);
    }
    
    res.json({
      success: true,
      journey: journeyComplete,
      continuousGeneration
    });

  } catch (error) {
    console.error('[journey-sim] Journey simulation failed:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============ VCARB LAP-BY-LAP RACE SIMULATION ============
// Track active race simulations
const activeVcarbRaces = new Map();

/**
 * Generate realistic per-lap telemetry for Dynatrace Linz.
 * Values evolve based on lap number, tyre stint, fuel load, etc.
 */
function generateLapTelemetry(lap, totalLaps, pitStopLaps, tyreStrategy) {
  // Determine stint: which pit stops have happened before this lap
  const completedPits = pitStopLaps.filter(p => p < lap);
  const lastPitLap = completedPits.length > 0 ? completedPits[completedPits.length - 1] : 0;
  const stintLap = lap - lastPitLap; // laps since last pit stop (or race start)
  const stintIndex = completedPits.length; // which stint we're in (0, 1, 2)
  const isPitInLap = pitStopLaps.includes(lap);
  const compound = tyreStrategy[stintIndex] || 'Hard';

  // Fuel: starts at 110kg, burns ~1.75 kg/lap
  const fuelRemaining = Math.max(110 - (lap * 1.75), 2);
  const fuelEffect = (110 - fuelRemaining) * 0.018; // lighter car = faster

  // Tyre degradation: increases with age, varies by compound
  const compoundDegRate = compound === 'Soft' ? 0.12 : compound === 'Medium' ? 0.08 : 0.05;
  const tyreDeg = Math.min(stintLap * compoundDegRate, 3.5);

  // Base lap time: ~87.5s at Dynatrace Linz in optimal conditions
  const baseLap = 87.5 - fuelEffect + tyreDeg + (Math.random() - 0.5) * 0.5;
  // Pit in-lap is slower (pit entry), pit out-lap is slower (cold tyres)
  const pitPenalty = isPitInLap ? 2.5 : (lap > 1 && pitStopLaps.includes(lap - 1)) ? 1.2 : 0;
  const lapTime = Number((baseLap + pitPenalty).toFixed(3));
  const s1Frac = 0.322, s2Frac = 0.356, s3Frac = 0.322;

  // Tyre temps: increase with stint age
  const baseTyreTemp = compound === 'Soft' ? 100 : compound === 'Medium' ? 96 : 93;
  const tyreHeat = Math.min(stintLap * 1.5, 20);

  // Tyre wear: increases with stint
  const wearRate = compound === 'Soft' ? 4.5 : compound === 'Medium' ? 3.0 : 2.0;
  const baseWear = Math.min(stintLap * wearRate, 85);

  // ERS cycles every ~3 laps
  const ersCycle = ((lap * 1.3) % 3) / 3;
  const ersCharge = Math.round(100 - ersCycle * 80 + Math.random() * 10);

  // Positions: Lawson starts P6, Lindblad starts P9
  // Dynamic positions with random battles, overtakes, and position changes
  // Base trajectory: Lawson P6→P1, Lindblad P9→P3, but with lap-to-lap fluctuation
  const lawsonBase = 6;
  const lindbladBase = 9;

  // Lawson target progression
  let targetLawson = lawsonBase;
  if (lap >= 5) targetLawson = 5;
  if (lap >= 12) targetLawson = 4;
  if (lap >= 18) targetLawson = 3;
  if (lap >= 26) targetLawson = 4;   // loses a spot
  if (lap >= 30) targetLawson = 3;
  if (lap >= 36) targetLawson = 2;
  if (lap >= 44) targetLawson = 2;
  if (lap >= 49) targetLawson = 1;

  // Lindblad target progression
  let targetLindblad = lindbladBase;
  if (lap >= 4) targetLindblad = 8;
  if (lap >= 8) targetLindblad = 7;
  if (lap >= 14) targetLindblad = 6;
  if (lap >= 18) targetLindblad = 5;
  if (lap >= 24) targetLindblad = 6;  // loses a spot
  if (lap >= 28) targetLindblad = 5;
  if (lap >= 35) targetLindblad = 4;
  if (lap >= 42) targetLindblad = 4;
  if (lap >= 48) targetLindblad = 3;

  // Add random noise: drivers can be +/- 1-2 positions from target on any lap
  // Simulates battling, dirty air, blue flags, safety car bunching
  const battleNoise = () => {
    const rnd = Math.random();
    if (rnd < 0.15) return -2;   // dramatic overtake, gained 2
    if (rnd < 0.35) return -1;   // clean overtake
    if (rnd < 0.65) return 0;    // holding position
    if (rnd < 0.85) return 1;    // lost a position
    return 2;                    // lost 2 positions (mistake/undercut)
  };
  const posLawson = Math.max(1, Math.min(20, targetLawson + battleNoise()));
  const posLindblad = Math.max(1, Math.min(20, targetLindblad + battleNoise()));

  const r = () => Math.random();

  return {
    lapNumber: lap,
    totalLaps,
    lapTimeSec: lapTime,
    sectorOneTimeSec: Number((lapTime * s1Frac + (r() - 0.5) * 0.25).toFixed(3)),
    sectorTwoTimeSec: Number((lapTime * s2Frac + (r() - 0.5) * 0.25).toFixed(3)),
    sectorThreeTimeSec: Number((lapTime * s3Frac + (r() - 0.5) * 0.25).toFixed(3)),
    topSpeedMph: Math.round(204 + r() * 9),
    maxGForceLateral: Number((4.5 + r() * 1.0).toFixed(1)),
    maxGForceBraking: Number((5.0 + r() * 1.0).toFixed(1)),
    tyreSurfaceTempFL: Math.round(baseTyreTemp + tyreHeat - 2 + r() * 4),
    tyreSurfaceTempFR: Math.round(baseTyreTemp + tyreHeat + r() * 4),
    tyreSurfaceTempRL: Math.round(baseTyreTemp + tyreHeat + 3 + r() * 4),
    tyreSurfaceTempRR: Math.round(baseTyreTemp + tyreHeat + 5 + r() * 4),
    tyreWearPercentFL: Math.round(Math.min(baseWear + r() * 3, 90)),
    tyreWearPercentFR: Math.round(Math.min(baseWear + 2 + r() * 3, 92)),
    tyreWearPercentRL: Math.round(Math.min(baseWear - 2 + r() * 3, 88)),
    tyreWearPercentRR: Math.round(Math.min(baseWear - 1 + r() * 3, 89)),
    tyreCompound: compound,
    tyrePressurePsiFL: Number((21.5 + stintLap * 0.04 + r() * 0.3).toFixed(1)),
    tyrePressurePsiFR: Number((21.7 + stintLap * 0.04 + r() * 0.3).toFixed(1)),
    tyrePressurePsiRL: Number((20.5 + stintLap * 0.04 + r() * 0.3).toFixed(1)),
    tyrePressurePsiRR: Number((20.7 + stintLap * 0.04 + r() * 0.3).toFixed(1)),
    brakeDiscTempFrontC: Math.round(650 + stintLap * 8 + r() * 50),
    brakeDiscTempRearC: Math.round(580 + stintLap * 7 + r() * 40),
    brakePadWearPercentF: Math.round(Math.min(lap * 1.3 + r() * 3, 85)),
    brakePadWearPercentR: Math.round(Math.min(lap * 1.0 + r() * 3, 70)),
    fuelRemainingKg: Number(fuelRemaining.toFixed(1)),
    fuelBurnRateKgPerLap: Number((1.72 + r() * 0.15).toFixed(2)),
    ersStateOfChargePercent: Math.max(5, Math.min(100, ersCharge)),
    ersDeployKW: Math.round(120 + r() * 230),
    ersHarvestKW: Math.round(40 + r() * 100),
    engineRPM: Math.round(10500 + r() * 4500),
    engineTempCoolantC: Math.round(108 + stintLap * 0.3 + r() * 5),
    engineTempOilC: Math.round(125 + stintLap * 0.3 + r() * 5),
    drsActivated: r() > 0.4 ? 1 : 0,
    drsActivationsPerLap: Math.round(r() * 2),
    positionCar30: posLawson,
    positionCar41: posLindblad,
    gapToLeaderSec: Number((2.0 + lap * 0.08 + (r() - 0.5) * 1.5).toFixed(1)),
    gapToCarAheadSec: Number((0.3 + r() * 2.0).toFixed(1)),
    overtakeAttempts: posLawson < targetLawson || posLindblad < targetLindblad ? Math.floor(r() * 3) + 1 : Math.floor(r() * 2),
    overtakeSuccessful: posLawson < targetLawson || posLindblad < targetLindblad ? 1 : Math.floor(r() * 2),
    windSpeedMph: Math.round(4 + r() * 12),
    windDirectionDeg: Math.round(r() * 360),
    trackTempC: Math.round(32 + r() * 10),
    ambientTempC: Math.round(18 + r() * 9),
    humidity: Math.round(42 + r() * 28),
    rainProbabilityPercent: Math.round(r() * 15),
    downforceN: Math.round(13800 + r() * 1700),
    dragCoefficientCd: Number((0.84 + r() * 0.09).toFixed(2)),
    telemetryChannelsActive: Math.round(295 + r() * 17),
    telemetryLatencyMs: Math.round(35 + r() * 50),
    dataRateGbps: Number((1.1 + r() * 0.6).toFixed(1)),
    sensorHealthPercent: Number((98.5 + r() * 1.5).toFixed(1)),
    radioTransmissions: Math.round(8 + r() * 22),
    safetyCarDeployed: r() > 0.96 ? 1 : 0,
    driverCar: r() > 0.5 ? 'Lawson #30' : 'Lindblad #41',
    sessionType: 'Race',
    circuitName: 'Dynatrace Linz',
    isPitLap: isPitInLap ? 1 : 0,
    pitStopTimeSec: isPitInLap ? Number((1.87 + r() * 0.35).toFixed(2)) : null,
    pitCrewReadinessPercent: isPitInLap ? Math.round(95 + r() * 5) : null,
    channel: ['trackside_pit_wall', 'faenza_war_room', 'milton_keynes_ops'][Math.floor(r() * 3)],
    deviceType: ['pit_wall_terminal', 'war_room_workstation', 'tablet_trackside'][Math.floor(r() * 3)],
    region: 'Linz, Austria',
    segment: ['telemetry', 'strategy', 'pit_operations'][Math.floor(r() * 3)],
  };
}

router.post('/simulate-vcarb-race', async (req, res) => {
  journeyLogger.log('[vcarb-race] 🏁 Starting VCARB Dynatrace Linz lap-by-lap race simulation');

  const raceId = `race_linz_${Date.now()}`;
  const totalLaps = 52;
  const pitStopLaps = [17, 35]; // 2-stop strategy: Soft → Medium → Hard
  const tyreStrategy = ['Soft', 'Medium', 'Hard'];
  const intervalMs = req.body.intervalMs || 120000; // default 2 min per lap (~104 min race)

  try {
    // Load VCARB config
    const configPath = path.join(process.cwd(), 'saved-configs', 'config-vcarb-race-operations.json');
    if (!fs.existsSync(configPath)) {
      return res.status(404).json({ success: false, error: 'VCARB config not found' });
    }
    const vcarbConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    const companyName = vcarbConfig.companyName || 'Visa Cash App Racing Bulls';
    const companyContext = {
      companyName,
      domain: vcarbConfig.domain || 'https://www.visacashapprb.com',
      industryType: vcarbConfig.industryType || 'Formula 1 & Motorsport',
      journeyType: vcarbConfig.journeyType || '2026 Dynatrace Linz Grand Prix',
    };

    // ── Phase 1: Fire pre-race steps (1-5) immediately ──
    const preRaceSteps = (vcarbConfig.steps || []).slice(0, 5);
    const preRaceResults = [];

    for (const step of preRaceSteps) {
      const stepName = step.stepName;
      const serviceName = step.serviceName || `${stepName}Service`;
      try {
        const port = await ensureServiceRunning(stepName, {
          ...companyContext, stepName, serviceName,
          description: step.description, category: step.category,
        });
        if (!port) {
          preRaceResults.push({ stepName, status: 'failed', error: 'No port available' });
          continue;
        }
        const payload = {
          journeyId: vcarbConfig.journeyId || raceId,
          correlationId: raceId,
          startTime: new Date().toISOString(),
          companyName: companyContext.companyName,
          domain: companyContext.domain,
          industryType: companyContext.industryType,
          journeyType: companyContext.journeyType,
          serviceName,
          stepName,
          stepIndex: step.stepIndex || preRaceSteps.indexOf(step) + 1,
          totalSteps: 8,
          additionalFields: {
            raceId,
            sessionType: step.stepIndex <= 2 ? 'Setup' : step.stepIndex === 3 ? 'FP1' : step.stepIndex === 4 ? 'Qualifying' : 'Pre-Race',
            circuitName: 'Dynatrace Linz',
            driverCar: Math.random() > 0.5 ? 'Lawson #30' : 'Lindblad #41',
            channel: 'trackside_pit_wall',
            region: 'Linz, Austria',
            hasError: false,
          },
          hasError: false,
        };
        await callDynamicService(stepName, port, payload, {});
        preRaceResults.push({ stepName, status: 'completed' });
        journeyLogger.log(`[vcarb-race] ✅ Pre-race step complete: ${stepName}`);
      } catch (err) {
        preRaceResults.push({ stepName, status: 'failed', error: err.message });
        console.error(`[vcarb-race] ❌ Pre-race step failed: ${stepName}:`, err.message);
      }
    }

    // ── Phase 2: Ensure race services are running ──
    const raceStepName = 'LinzGrandPrix';
    const pitStepName = 'LinzPitStops';
    const debriefStepName = 'LinzPostRaceDebrief';

    await ensureServiceRunning(raceStepName, { ...companyContext, stepName: raceStepName, serviceName: 'RaceExecutionService' });
    await ensureServiceRunning(pitStepName, { ...companyContext, stepName: pitStepName, serviceName: 'PitStopService' });
    await ensureServiceRunning(debriefStepName, { ...companyContext, stepName: debriefStepName, serviceName: 'PostRaceAnalyticsService' });

    // ── Phase 3: Start background lap-by-lap simulation ──
    let currentLap = 0;
    const raceState = { raceId, currentLap: 0, totalLaps, status: 'racing', startTime: Date.now(), preRaceResults };

    const raceInterval = setInterval(async () => {
      currentLap++;
      raceState.currentLap = currentLap;

      if (currentLap > totalLaps) {
        // Race complete — fire debrief
        clearInterval(raceInterval);
        raceState.status = 'finished';
        journeyLogger.log(`[vcarb-race] 🏁 RACE COMPLETE — ${totalLaps} laps finished`);

        try {
          const debriefPort = await ensureServiceRunning(debriefStepName, { ...companyContext, stepName: debriefStepName, serviceName: 'PostRaceAnalyticsService' });
          if (debriefPort) {
            await callDynamicService(debriefStepName, debriefPort, {
              journeyId: vcarbConfig.journeyId || raceId,
              correlationId: raceId,
              companyName: companyContext.companyName,
              domain: companyContext.domain,
              industryType: companyContext.industryType,
              journeyType: companyContext.journeyType,
              serviceName: 'PostRaceAnalyticsService',
              stepName: debriefStepName,
              stepIndex: 8,
              totalSteps: 8,
              additionalFields: { raceId, sessionType: 'Post-Race Debrief', circuitName: 'Dynatrace Linz', totalLaps, driverCar: 'Lawson #30', hasError: false },
              hasError: false,
            }, {});
            journeyLogger.log(`[vcarb-race] ✅ Post-race debrief fired`);
          }
        } catch (err) {
          console.error(`[vcarb-race] ❌ Debrief error:`, err.message);
        }
        activeVcarbRaces.delete(raceId);
        return;
      }

      // Generate lap telemetry
      const lapData = generateLapTelemetry(currentLap, totalLaps, pitStopLaps, tyreStrategy);
      const isPitLap = pitStopLaps.includes(currentLap);

      journeyLogger.log(`[vcarb-race] 🏎️ Lap ${currentLap}/${totalLaps} | ${lapData.lapTimeSec}s | ${lapData.tyreCompound} | Fuel: ${lapData.fuelRemainingKg}kg${isPitLap ? ' | 🔧 PIT STOP' : ''}`);

      try {
        // Fire race lap bizevent
        const racePort = await ensureServiceRunning(raceStepName, { ...companyContext, stepName: raceStepName, serviceName: 'RaceExecutionService' });
        if (racePort) {
          await callDynamicService(raceStepName, racePort, {
            journeyId: vcarbConfig.journeyId || raceId,
            correlationId: raceId,
            companyName: companyContext.companyName,
            domain: companyContext.domain,
            industryType: companyContext.industryType,
            journeyType: companyContext.journeyType,
            serviceName: 'RaceExecutionService',
            stepName: raceStepName,
            stepIndex: 6,
            totalSteps: 8,
            additionalFields: { ...lapData, raceId, hasError: false },
            hasError: false,
          }, {});
        }

        // Fire pit stop bizevent on pit laps
        if (isPitLap) {
          const pitPort = await ensureServiceRunning(pitStepName, { ...companyContext, stepName: pitStepName, serviceName: 'PitStopService' });
          if (pitPort) {
            await callDynamicService(pitStepName, pitPort, {
              journeyId: vcarbConfig.journeyId || raceId,
              correlationId: raceId,
              companyName: companyContext.companyName,
              domain: companyContext.domain,
              industryType: companyContext.industryType,
              journeyType: companyContext.journeyType,
              serviceName: 'PitStopService',
              stepName: pitStepName,
              stepIndex: 7,
              totalSteps: 8,
              additionalFields: {
                raceId,
                lapNumber: currentLap,
                pitStopTimeSec: lapData.pitStopTimeSec,
                pitCrewReadinessPercent: lapData.pitCrewReadinessPercent,
                tyreCompoundOld: tyreStrategy[pitStopLaps.indexOf(currentLap)] || 'Soft',
                tyreCompoundNew: tyreStrategy[pitStopLaps.indexOf(currentLap) + 1] || 'Hard',
                driverCar: lapData.driverCar,
                circuitName: 'Dynatrace Linz',
                sessionType: 'Race',
                hasError: false,
              },
              hasError: false,
            }, {});
            journeyLogger.log(`[vcarb-race] 🔧 Pit stop event sent — ${lapData.pitStopTimeSec}s`);
          }
        }
      } catch (err) {
        console.error(`[vcarb-race] ❌ Lap ${currentLap} error:`, err.message);
      }
    }, intervalMs);

    activeVcarbRaces.set(raceId, { interval: raceInterval, state: raceState });

    journeyLogger.log(`[vcarb-race] 🏁 Race ${raceId} started — ${totalLaps} laps at ${intervalMs / 1000}s/lap`);
    res.json({
      success: true,
      raceId,
      totalLaps,
      pitStopLaps,
      tyreStrategy,
      intervalMs,
      preRaceStepsCompleted: preRaceResults.filter(r => r.status === 'completed').length,
      preRaceResults,
      message: `Race simulation started. ${totalLaps} laps, 1 lap every ${intervalMs / 1000}s. Pre-race steps 1-5 fired immediately.`,
    });
  } catch (error) {
    console.error('[vcarb-race] Race simulation start failed:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get VCARB race status
router.get('/vcarb-race-status/:raceId', (req, res) => {
  const race = activeVcarbRaces.get(req.params.raceId);
  if (!race) {
    return res.json({ success: true, status: 'not_found', message: 'Race not found or already finished' });
  }
  res.json({ success: true, ...race.state });
});

// Stop VCARB race
router.post('/stop-vcarb-race/:raceId', (req, res) => {
  const race = activeVcarbRaces.get(req.params.raceId);
  if (!race) {
    return res.json({ success: true, status: 'not_found', message: 'Race not found or already finished' });
  }
  clearInterval(race.interval);
  race.state.status = 'stopped';
  activeVcarbRaces.delete(req.params.raceId);
  journeyLogger.log(`[vcarb-race] 🛑 Race ${req.params.raceId} stopped at lap ${race.state.currentLap}`);
  res.json({ success: true, status: 'stopped', stoppedAtLap: race.state.currentLap });
});

// Multiple customer journey simulation with detailed output
router.post('/simulate-multiple-journeys', async (req, res) => {
  journeyLogger.log('[journey-sim] Multiple journeys simulation called');
  try {
    const { 
      customers = 1,
      thinkTimeMs = 250,
      aiJourney,
      journey,
      errorSimulationEnabled: _errorSimFlag2 = false
    } = req.body || {};

    // v2.6.6: Force-disable legacy error simulation
    const errorSimulationEnabled = false;

    // Enforce customer limit of 5
    const requestedCustomers = Number(customers || 1);
    if (requestedCustomers > 5) {
      return res.status(400).json({
        ok: false,
        error: `Customer limit exceeded. Maximum allowed: 5, requested: ${requestedCustomers}`,
        maxCustomers: 5,
        requestedCustomers: requestedCustomers
      });
    }

    // Use aiJourney or journey
    const journeyObj = aiJourney || journey || {};
    
    // Extract and process payload data similar to single journey endpoint
    const journeyId = `journey_${Date.now()}`;
    const correlationId = req.correlationId || crypto.randomUUID();
    
    // Extract company context and all business analytics details
    const currentPayload = {
      journeyId: journeyObj.journeyId || journeyId,
      correlationId,
      startTime: new Date().toISOString(),
      companyName: journeyObj.companyName || req.body.companyName || 'DefaultCompany',
      domain: journeyObj.domain || req.body.domain || 'default.com',
      industryType: journeyObj.industryType || req.body.industryType || 'general',
      additionalFields: journeyObj.additionalFields || req.body.additionalFields || null,
      customerProfile: journeyObj.customerProfile || req.body.customerProfile || null,
      traceMetadata: journeyObj.traceMetadata || req.body.traceMetadata || null,
      sources: journeyObj.sources || req.body.sources || [],
      provider: journeyObj.provider || req.body.provider || 'unknown',
      steps: journeyObj.steps || req.body.steps || []
    };
    
    // Convert arrays to single values for realistic customer journeys
    function simplifyFieldArrays(obj) {
      if (!obj || typeof obj !== 'object') return {};
      
      const simplified = {};
      Object.keys(obj).forEach(key => {
        const value = obj[key];
        if (Array.isArray(value) && value.length > 0) {
          // For realistic customer journeys, pick ONE item instead of arrays
          const randomIndex = Math.floor(Math.random() * value.length);
          simplified[key] = value[randomIndex];
        } else if (value !== null && value !== undefined && typeof value === 'object') {
          // Recursively simplify nested objects
          simplified[key] = simplifyFieldArrays(value);
        } else if (value !== null && value !== undefined) {
          // Keep non-null, non-undefined values as-is
          simplified[key] = value;
        }
      });
      return simplified;
    }
    
    // Simplify all field collections to single values for realistic journey simulation
    currentPayload.additionalFields = currentPayload.additionalFields ? simplifyFieldArrays(currentPayload.additionalFields) : {};
    currentPayload.customerProfile = currentPayload.customerProfile ? simplifyFieldArrays(currentPayload.customerProfile) : {};
    if (currentPayload.traceMetadata) {
      if (currentPayload.traceMetadata.businessContext) {
        currentPayload.traceMetadata.businessContext = simplifyFieldArrays(currentPayload.traceMetadata.businessContext);
      }
    } else {
      currentPayload.traceMetadata = {};
    }
    
    // Debug logging after processing
    journeyLogger.log('[journey-sim] MULTIPLE-JOURNEYS currentPayload.additionalFields:', currentPayload.additionalFields);
    
    // Debug logging for payload structure
    journeyLogger.log('[journey-sim] Request body keys:', Object.keys(req.body));
    journeyLogger.log('[journey-sim] additionalFields location check:', {
      'req.body.additionalFields': !!req.body.additionalFields,
      'journeyObj.additionalFields': !!journeyObj.additionalFields,
      'req.body.customerProfile': !!req.body.customerProfile,
      'journeyObj.customerProfile': !!journeyObj.customerProfile,
      'req.body.traceMetadata': !!req.body.traceMetadata,
      'journeyObj.traceMetadata': !!journeyObj.traceMetadata
    });
    
    // Enhanced debugging - show actual values
    journeyLogger.log('[journey-sim] DEBUGGING - FULL REQUEST BODY:', JSON.stringify(req.body, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - Full request body keys:', Object.keys(req.body));
    journeyLogger.log('[journey-sim] DEBUGGING - req.body.additionalFields:', JSON.stringify(req.body.additionalFields, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - req.body.customerProfile:', JSON.stringify(req.body.customerProfile, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - req.body.traceMetadata:', JSON.stringify(req.body.traceMetadata, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - journeyObj:', JSON.stringify(journeyObj, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - journeyObj keys:', Object.keys(journeyObj));
    journeyLogger.log('[journey-sim] DEBUGGING - journeyObj.additionalFields:', JSON.stringify(journeyObj.additionalFields, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - journeyObj.customerProfile:', JSON.stringify(journeyObj.customerProfile, null, 2));
    journeyLogger.log('[journey-sim] DEBUGGING - journeyObj.traceMetadata:', JSON.stringify(journeyObj.traceMetadata, null, 2));
    
    if (!journeyObj.steps || !Array.isArray(journeyObj.steps)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing aiJourney.steps or journey.steps array' 
      });
    }

    const results = [];
    let totalSuccessful = 0;
    let totalFailed = 0;
    let failureCount = 0;
    const maxFailuresBeforeSlowdown = 3;

    journeyLogger.log(`[journey-sim] Running ${customers} customer journeys sequentially for reliability`);

    // Process customers sequentially (not in parallel) to prevent service overload
    for (let customerIndex = 0; customerIndex < customers; customerIndex++) {
      try {
        // Generate unique IDs for each customer
        const uniqueId = Date.now() + customerIndex;
        const journeyId = `journey_${uniqueId}`;
        const customerId = `customer_${uniqueId}`;
        const correlationId = crypto.randomUUID();

        journeyLogger.log(`[journey-sim] Starting journey for customer ${customerIndex + 1}/${customers}, correlationId: ${correlationId}`);

        // Prepare step data with duration fields from Copilot response
        let stepData = journeyObj.steps.map(step => {
          const stepName = step.stepName || step.name || step.step || step.title || 'UnknownStep';
          const description = step.description || step.action || step.summary || '';
          const category = step.category || step.type || step.phase || '';
          
          return {
            stepName,
            serviceName: getServiceNameFromStep(stepName),
            description,
            category,
            // Include Copilot duration fields for OneAgent capture
            estimatedDuration: step.estimatedDuration,
            businessRationale: step.businessRationale,
            substeps: step.substeps,
            originalStep: step,
            hasError: errorSimulationEnabled ? computeCustomerError(companyName, step.stepName || step.name || 'UnknownStep').hasError : false
          };
        });

        // Keep step fan-out consistent with single-journey simulation.
        const stepCountBeforeNormalization = stepData.length;
        stepData = normalizeJourneyStepCount(stepData, {
          industryType: journeyObj.industryType || req.body.industryType || 'general',
          companyName,
          journeyType: journeyObj.journeyType,
          executionEngine: journeyObj.executionEngine || 'manual',
        });
        if (stepCountBeforeNormalization !== stepData.length) {
          journeyLogger.log(`[journey-sim] simulate-multiple-journeys normalized step count: ${stepCountBeforeNormalization} -> ${stepData.length}`);
        }

        // Simulate the journey
        const customerJourney = {
          customerIndex: customerIndex + 1,
          journeyId,
          customerId, 
          correlationId,
          stepNames: stepData.map(s => s.stepName),
          serviceNames: stepData.map(s => s.serviceName),
          steps: [],
          totalTime: 0,
          status: 'in_progress'
        };

        // Ensure all services are running first before processing any steps
        journeyLogger.log(`[journey-sim] Customer ${customerIndex + 1}: Ensuring all services are ready...`);
        const companyName = journeyObj.companyName || journeyObj.company || 'DefaultCompany';
        const domain = journeyObj.domain || inferDomain(journeyObj) || 'default.com';
        const industryType = journeyObj.industryType || journeyObj.industry || 'general';
        
        // Pre-start all services for this customer's journey
        const servicePorts = new Map();
        for (const step of stepData) {
          const port = await ensureServiceRunning(step.stepName, { 
            companyName, 
            domain, 
            industryType, 
            stepName: step.stepName, 
            serviceName: step.serviceName,
            description: step.description,
            category: step.category
          });
          servicePorts.set(step.stepName, port);
        }

        // Wait for all services to be fully ready with progressive delay for later customers
        const stabilizationDelay = Math.min(1000 + (customerIndex * 300), 5000);
        journeyLogger.log(`[journey-sim] Customer ${customerIndex + 1}: Waiting ${stabilizationDelay}ms for services to stabilize...`);
        await new Promise(resolve => setTimeout(resolve, stabilizationDelay));

        // Process each step in sequence using pre-allocated ports
        for (let stepIndex = 0; stepIndex < stepData.length; stepIndex++) {
          const step = stepData[stepIndex];
          const stepStartTime = Date.now();

          try {
            const port = servicePorts.get(step.stepName);
            
            // Enhanced service readiness verification
            journeyLogger.log(`[journey-sim] Customer ${customerIndex + 1}: Verifying ${step.stepName} on port ${port}`);

            let serviceReady = false;
            let verificationAttempts = 0;
            const maxVerificationAttempts = 6;
            
            while (!serviceReady && verificationAttempts < maxVerificationAttempts) {
              try {
                const healthCheckResult = await new Promise((resolve) => {
                  const healthReq = http.request({
                    hostname: '127.0.0.1',
                    port: port,
                    path: '/health',
                    method: 'GET',
                    timeout: 3000
                  }, (res) => {
                    let body = '';
                    res.on('data', chunk => body += chunk);
                    res.on('end', () => resolve({ status: res.statusCode, body, ready: res.statusCode === 200 }));
                  });
                  
                  healthReq.on('error', (err) => resolve({ status: 'error', error: err.code, ready: false }));
                  healthReq.on('timeout', () => {
                    healthReq.destroy();
                    resolve({ status: 'timeout', ready: false });
                  });
                  healthReq.end();
                });
                
                if (healthCheckResult.ready) {
                  serviceReady = true;
                } else {
                  verificationAttempts++;
                  if (verificationAttempts < maxVerificationAttempts) {
                    const backoffDelay = 500 + (verificationAttempts * 300);
                    await new Promise(resolve => setTimeout(resolve, backoffDelay));
                  }
                }
              } catch (error) {
                verificationAttempts++;
                if (verificationAttempts < maxVerificationAttempts) {
                  await new Promise(resolve => setTimeout(resolve, 500 + (verificationAttempts * 300)));
                }
              }
            }
            
            if (!serviceReady) {
              // Create fallback response that still generates meaningful trace data
              journeyLogger.log(`[journey-sim] Service ${step.stepName} unavailable, creating fallback response`);
              
              const stepResult = {
                stepName: step.stepName,
                serviceName: step.serviceName,
                processingTime: 120 + Math.random() * 180,
                status: 'completed', // Mark as completed to continue journey
                httpStatus: 200,
                fallback: true,
                estimatedDuration: step.estimatedDuration,
                businessRationale: step.businessRationale,
                category: step.category,
                substeps: step.substeps
              };

              customerJourney.steps.push(stepResult);
              customerJourney.totalTime += stepResult.processingTime;
              continue;
            }

            // Build comprehensive step payload
            const payload = {
              journeyId,
              customerId,
              correlationId,
              startTime: new Date().toISOString(),
              companyName,
              domain,
              industryType,
              
              // Current step specific data
              stepName: step.stepName,
              stepIndex: stepIndex + 1,
              totalSteps: stepData.length,
              stepDescription: step.description,
              stepCategory: step.category,
              thinkTimeMs,
              hasError: errorSimulationEnabled ? computeCustomerError(companyName, step.stepName).hasError : false,
              
              // Duration and business context
              estimatedDuration: step.estimatedDuration,
              businessRationale: step.businessRationale,
              category: step.category,
              substeps: step.substeps,
              chaosDirective: step.originalStep?.chaosDirective || step.originalStep?.chaosEngineeringStep || step.originalStep?.errorPlan ? {
                faultType: step.originalStep?.chaosDirective?.faultType || step.originalStep?.chaosDirective?.type || step.originalStep?.errorPlan || null,
                targetService: step.originalStep?.chaosDirective?.targetService || step.serviceName || null,
                impact: step.originalStep?.chaosDirective?.impact || step.originalStep?.chaosDirective?.businessImpact || null,
                targetField: step.originalStep?.chaosDirective?.targetField || step.originalStep?.errorHint || null,
                stepName: step.stepName,
              } : null,
              estimatedDurationMs: step.estimatedDuration ? step.estimatedDuration * 60 * 1000 : null,
              subSteps: step.substeps || [],
              
              // Customer context
              customerIndex: customerIndex + 1,
              totalCustomers: customers,
              
              // Business context - merge hasError into additionalFields for OneAgent bizevent capture
              additionalFields: {
                ...(currentPayload.additionalFields || {}),
                hasError: errorSimulationEnabled ? computeCustomerError(companyName, step.stepName).hasError : false
              },
              customerProfile: currentPayload.customerProfile || {},
              traceMetadata: currentPayload.traceMetadata || {},
              sources: currentPayload.sources || [],
              provider: currentPayload.provider || 'unknown'
            };

            applySemanticChaosMutation(payload, step);

            // Enhanced tracing headers
            const traceHeaders = {
              'traceparent': `00-${crypto.randomBytes(16).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`,
              'x-correlation-id': correlationId,
              'x-customer-index': String(customerIndex + 1),
              'x-customer-total': String(customers)
            };

            journeyLogger.log(`[journey-sim] Customer ${customerIndex + 1}: Calling ${step.stepName} on port ${port}`);
            const response = await callDynamicService(step.stepName, port, payload, traceHeaders);
            const processingTime = Date.now() - stepStartTime;

            // Enhanced response evaluation
            const isSuccessful = response && 
              response.status !== 'failed' && 
              !response.errorType &&
              (!response.httpStatus || response.httpStatus < 400);

            const stepResult = {
              stepName: step.stepName,
              serviceName: step.serviceName,
              processingTime,
              status: isSuccessful ? 'completed' : 'failed',
              httpStatus: response?.httpStatus || 200,
              errorType: response?.errorType,
              error: response?.error,
              estimatedDuration: step.estimatedDuration,
              businessRationale: step.businessRationale,
              category: step.category,
              substeps: step.substeps
            };

            customerJourney.steps.push(stepResult);
            customerJourney.totalTime += processingTime;

            journeyLogger.log(`[journey-sim] ${isSuccessful ? '✅' : '❌'} Step ${stepIndex + 1}: ${step.serviceName} (customer ${customerIndex + 1}) - ${stepResult.status}`);

            // Adaptive delay between steps
            if (stepIndex < stepData.length - 1) {
              const adaptiveDelay = Math.max(thinkTimeMs, 200) + (customerIndex * 50);
              await new Promise(resolve => setTimeout(resolve, adaptiveDelay));
            }

          } catch (stepError) {
            console.error(`[journey-sim] Step ${step.stepName} failed for customer ${customerIndex + 1}:`, stepError.message);
            const processingTime = Date.now() - stepStartTime;
            
            customerJourney.steps.push({
              stepName: step.stepName,
              serviceName: step.serviceName,
              processingTime,
              status: 'failed',
              error: stepError.message,
              estimatedDuration: step.estimatedDuration,
              businessRationale: step.businessRationale,
              category: step.category,
              substeps: step.substeps
            });
            customerJourney.totalTime += processingTime;
            
            // Continue to next step even if this one failed
            journeyLogger.log(`[journey-sim] Continuing journey for customer ${customerIndex + 1} despite step failure`);
          }
        }
        for (let stepIndex = 0; stepIndex < stepData.length; stepIndex++) {
          const step = stepData[stepIndex];
          const stepStartTime = Date.now();

          try {
            // Ensure service is running for this step with proper company context
            const companyName = journeyObj.companyName || journeyObj.company || 'DefaultCompany';
            const domain = journeyObj.domain || inferDomain(journeyObj) || 'default.com';
            const industryType = journeyObj.industryType || journeyObj.industry || 'general';
            
            const port = await ensureServiceRunning(step.stepName, { 
              companyName, 
              domain, 
              industryType, 
              stepName: step.stepName, 
              serviceName: step.serviceName,
              description: step.description,
              category: step.category
            });
            
            // Add small delay to prevent race conditions in multi-customer simulations
            if (customerIndex > 0 && stepIndex === 0) {
              await new Promise(resolve => setTimeout(resolve, 100 * customerIndex));
            }
            
            // Verify service is actually responding on the allocated port
            journeyLogger.log(`[journey-sim] Customer ${customerIndex + 1}: Calling ${step.stepName} on port ${port}`);

            // Build step-specific payload - ONLY current step data, no full steps array
            const payload = {
              journeyId,
              customerId,
              correlationId,
              startTime: new Date().toISOString(),
              companyName: journeyObj.companyName || journeyObj.company || 'DefaultCompany',
              domain: journeyObj.domain || inferDomain(journeyObj) || 'default.com',
              industryType: journeyObj.industryType || journeyObj.industry || 'general',
              
              // Current step specific data ONLY
              stepName: step.stepName,
              stepIndex: stepIndex + 1,
              totalSteps: stepData.length,
              stepDescription: step.description,
              stepCategory: step.category,
              thinkTimeMs,
              hasError: errorSimulationEnabled ? computeCustomerError(companyName, step.stepName).hasError : false,
              
              // Add duration fields from Copilot response for OneAgent capture
              estimatedDuration: step.estimatedDuration,
              businessRationale: step.businessRationale,
              category: step.category,
              substeps: step.substeps,
              chaosDirective: step.originalStep?.chaosDirective || step.originalStep?.chaosEngineeringStep || step.originalStep?.errorPlan ? {
                faultType: step.originalStep?.chaosDirective?.faultType || step.originalStep?.chaosDirective?.type || step.originalStep?.errorPlan || null,
                targetService: step.originalStep?.chaosDirective?.targetService || step.serviceName || null,
                impact: step.originalStep?.chaosDirective?.impact || step.originalStep?.chaosDirective?.businessImpact || null,
                targetField: step.originalStep?.chaosDirective?.targetField || step.originalStep?.errorHint || null,
                stepName: step.stepName,
              } : null,
              // Convert estimated duration from minutes to milliseconds for processing simulation
              estimatedDurationMs: step.estimatedDuration ? step.estimatedDuration * 60 * 1000 : null,
              subSteps: step.substeps || [], // Legacy field for backward compatibility
              
              // Include full customer/business context - merge hasError into additionalFields for OneAgent bizevent
              additionalFields: {
                ...(currentPayload.additionalFields || {}),
                hasError: errorSimulationEnabled ? computeCustomerError(companyName, step.stepName).hasError : false
              },
              customerProfile: currentPayload.customerProfile || {},
              traceMetadata: currentPayload.traceMetadata || {},
              sources: currentPayload.sources || [],
              provider: currentPayload.provider || 'unknown'
            };

            // Enhanced debugging for payload values
            journeyLogger.log('[journey-sim] PAYLOAD DEBUGGING for step:', step.stepName);
            journeyLogger.log('[journey-sim] - journeyObj.additionalFields:', JSON.stringify(journeyObj.additionalFields, null, 2));
            journeyLogger.log('[journey-sim] - req.body.additionalFields:', JSON.stringify(req.body.additionalFields, null, 2));
            journeyLogger.log('[journey-sim] - Final payload.additionalFields:', JSON.stringify(payload.additionalFields, null, 2));
            journeyLogger.log('[journey-sim] - Final payload.customerProfile:', JSON.stringify(payload.customerProfile, null, 2));
            journeyLogger.log('[journey-sim] - Final payload.traceMetadata:', JSON.stringify(payload.traceMetadata, null, 2));

            // Wait a bit longer for services to start, especially during heavy load
            if (customerIndex > 2) {
              const additionalDelay = Math.min(customerIndex * 200, 2000); // Max 2 second delay
              journeyLogger.log(`[journey-sim] Customer ${customerIndex + 1}: Adding ${additionalDelay}ms delay for service stability`);
              await new Promise(resolve => setTimeout(resolve, additionalDelay));
            }
            
            // Verify service is ready before making the request
            let serviceReady = false;
            let retryCount = 0;
            const maxRetries = 5; // Increased retries
            
            while (!serviceReady && retryCount < maxRetries) {
              try {
                // Check if process is actually running first
                journeyLogger.log(`[journey-sim] Checking if service ${step.stepName} (PID from service-manager) is responding on port ${port}`);
                
                // Simple connectivity test with longer timeout
                const testResponse = await new Promise((resolve) => {
                  const testReq = http.request({
                    hostname: '127.0.0.1',
                    port: port,
                    path: '/health',
                    method: 'GET',
                    timeout: 2000 // Increased timeout
                  }, (res) => {
                    let body = '';
                    res.on('data', chunk => body += chunk);
                    res.on('end', () => resolve({ status: res.statusCode, body }));
                  });
                  testReq.on('error', (err) => {
                    journeyLogger.log(`[journey-sim] Health check error for ${step.stepName} on port ${port}:`, err.code);
                    resolve({ status: 'error', error: err.code });
                  });
                  testReq.on('timeout', () => {
                    journeyLogger.log(`[journey-sim] Health check timeout for ${step.stepName} on port ${port}`);
                    resolve({ status: 'timeout' });
                  });
                  testReq.end();
                });
                
                if (testResponse.status === 200) {
                  journeyLogger.log(`[journey-sim] Service ${step.stepName} is ready on port ${port}`);
                  serviceReady = true;
                } else {
                  retryCount++;
                  if (retryCount < maxRetries) {
                    const delay = 1000 + (retryCount * 500); // Progressive delay
                    journeyLogger.log(`[journey-sim] Service ${step.stepName} not ready on port ${port} (${testResponse.status}), retrying in ${delay}ms (attempt ${retryCount}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                  }
                }
              } catch (error) {
                retryCount++;
                if (retryCount < maxRetries) {
                  const delay = 1000 + (retryCount * 500);
                  journeyLogger.log(`[journey-sim] Service ${step.stepName} health check failed (${error.message}), retrying in ${delay}ms (attempt ${retryCount}/${maxRetries})`);
                  await new Promise(resolve => setTimeout(resolve, delay));
                }
              }
            }
            
            if (!serviceReady) {
              // Instead of failing, create a fallback trace response
              journeyLogger.log(`[journey-sim] Service ${step.stepName} unavailable, creating fallback trace response for customer ${customerIndex + 1}`);
              
              const fallbackResponse = {
                status: 'completed',
                stepName: step.stepName,
                serviceName: step.serviceName,
                httpStatus: 200,
                processingTime: 150 + Math.random() * 100,
                fallback: true,
                message: `Fallback response - service temporarily unavailable`,
                timestamp: new Date().toISOString(),
                // Include the full payload context in the fallback
                context: {
                  journeyId,
                  customerId,
                  correlationId,
                  stepIndex: stepIndex + 1,
                  totalSteps: stepData.length,
                  additionalFields: payload.additionalFields,
                  customerProfile: payload.customerProfile,
                  traceMetadata: payload.traceMetadata
                }
              };
              
              const stepResult = {
                stepName: step.stepName,
                serviceName: step.serviceName,
                processingTime: fallbackResponse.processingTime,
                status: 'completed', // Mark as completed so journey continues
                httpStatus: 200,
                fallback: true,
                estimatedDuration: step.estimatedDuration,
                businessRationale: step.businessRationale,
                category: step.category,
                substeps: step.substeps
              };

              customerJourney.steps.push(stepResult);
              customerJourney.totalTime += fallbackResponse.processingTime;
              
              journeyLogger.log(`[journey-sim] ✅ Fallback Step ${stepIndex + 1}: ${step.serviceName} (fallback trace created)`);
              continue; // Skip the actual service call and move to next step
            }

            // Call the service
            const traceHeaders = {
              'traceparent': `00-${crypto.randomBytes(16).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`,
              'x-correlation-id': correlationId
            };

            const response = await callDynamicService(step.stepName, port, payload, traceHeaders);
            const processingTime = Date.now() - stepStartTime;

            const stepResult = {
              stepName: step.stepName,
              serviceName: step.serviceName,
              processingTime,
              status: (response && response.httpStatus && response.httpStatus < 400) ? 'completed' : 'failed',
              httpStatus: response?.httpStatus || 200,
              // Include duration fields from Copilot response
              estimatedDuration: step.estimatedDuration,
              businessRationale: step.businessRationale,
              category: step.category,
              substeps: step.substeps
            };

            customerJourney.steps.push(stepResult);
            customerJourney.totalTime += processingTime;

            // Small delay between steps
            if (stepIndex < stepData.length - 1) {
              await new Promise(resolve => setTimeout(resolve, thinkTimeMs));
            }

          } catch (stepError) {
            console.error(`[journey-sim] Step ${step.stepName} failed for customer ${customerIndex + 1}:`, stepError.message);
            const processingTime = Date.now() - stepStartTime;
            
            customerJourney.steps.push({
              stepName: step.stepName,
              serviceName: step.serviceName,
              processingTime,
              status: 'failed',
              error: stepError.message,
              // Include duration fields from Copilot response even on failure
              estimatedDuration: step.estimatedDuration,
              businessRationale: step.businessRationale,
              category: step.category,
              substeps: step.substeps
            });
            customerJourney.totalTime += processingTime;
            break; // Stop processing further steps for this customer
          }
        }

        // Determine final status
        const completedSteps = customerJourney.steps.filter(s => s.status === 'completed').length;
        customerJourney.status = completedSteps === stepData.length ? 'completed' : 'failed';
        customerJourney.completedSteps = completedSteps;
        customerJourney.totalSteps = stepData.length;

        if (customerJourney.status === 'completed') {
          totalSuccessful++;
        } else {
          totalFailed++;
        }

        results.push(customerJourney);

        // Adaptive delay between customers based on failure count
        if (customerIndex < customers - 1) {
          let delay = 300 + (customerIndex * 100); // Base delay
          
          // If we've had failures, slow down significantly
          if (failureCount >= maxFailuresBeforeSlowdown) {
            delay = Math.min(2000 + (failureCount * 500), 5000); // Up to 5 second delay
            journeyLogger.log(`[journey-sim] ⚠️ High failure count (${failureCount}), using extended delay of ${delay}ms`);
          } else {
            delay = Math.min(delay, 1500); // Normal max delay
          }
          
          journeyLogger.log(`[journey-sim] Waiting ${delay}ms before starting customer ${customerIndex + 2}`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }

      } catch (customerError) {
        console.error(`[journey-sim] Customer ${customerIndex + 1} journey failed:`, customerError.message);
        totalFailed++;
        failureCount++;
        
        // Create a minimal journey trace even for failed customers
        const failedJourney = {
          customerIndex: customerIndex + 1,
          journeyId: `journey_${Date.now() + customerIndex}`,
          customerId: `customer_${Date.now() + customerIndex}`,
          correlationId: crypto.randomUUID(),
          status: 'failed',
          error: customerError.message,
          steps: [], // Empty steps array
          totalTime: 0,
          // Still include customer context for failed traces
          additionalFields: generateAdditionalFields(null, journeyObj.companyName || 'DefaultCompany', customerIndex),
          customerProfile: generateCustomerProfile(null, journeyObj.companyName || 'DefaultCompany', customerIndex),
          traceMetadata: generateTraceMetadata(null, crypto.randomUUID(), customerIndex)
        };
        
        results.push(failedJourney);
      }
    }

    // Calculate trace quality metrics
    const completedJourneys = results.filter(c => c.status === 'completed');
    const fallbackSteps = results.reduce((count, journey) => {
      if (journey.steps) {
        return count + journey.steps.filter(step => step.fallback).length;
      }
      return count;
    }, 0);
    
    const totalSteps = results.reduce((count, journey) => {
      return count + (journey.steps ? journey.steps.length : 0);
    }, 0);
    
    // Format the response with cleaner load test summary
    const summary = {
      totalCustomers: customers,
      successful: totalSuccessful,
      failed: totalFailed,
      successRate: `${((totalSuccessful / customers) * 100).toFixed(1)}%`,
      traceQuality: {
        totalTraces: results.length,
        totalSteps: totalSteps,
        fallbackSteps: fallbackSteps,
        realSteps: totalSteps - fallbackSteps,
        traceCompleteness: totalSteps > 0 ? `${(((totalSteps - fallbackSteps) / totalSteps) * 100).toFixed(1)}%` : '0%'
      }
    };

    // Create a clean summary for successful journeys
    const successfulJourneys = results.filter(c => c.status === 'completed');
    const failedJourneys = results.filter(c => c.status === 'failed');
    
    // Get average metrics from successful journeys
    const avgSteps = successfulJourneys.length > 0 ? 
      Math.round(successfulJourneys.reduce((sum, c) => sum + c.completedSteps, 0) / successfulJourneys.length) : 0;
    const avgTime = successfulJourneys.length > 0 ? 
      Math.round(successfulJourneys.reduce((sum, c) => sum + c.totalTime, 0) / successfulJourneys.length) : 0;

    // Create representative journey example from first successful customer
    let journeyExample = null;
    if (successfulJourneys.length > 0) {
      const example = successfulJourneys[0];
      const executionSteps = example.steps.map((step, index) => 
        `${step.status === 'completed' ? '✅' : '❌'} Step ${index + 1}: ${step.serviceName} (${step.processingTime}ms)`
      ).join('\n');

      const servicesUsed = example.steps.map(step => 
        step.stepName.replace(/Service$/, '')
      ).join(' → ');

      journeyExample = {
        execution: executionSteps,
        servicesUsed: servicesUsed,
        correlationId: example.correlationId
      };
    }

    // Collect all correlation IDs
    const correlationIds = results.map(c => c.correlationId);
    
    // Collect error summary
    const errorSummary = failedJourneys.length > 0 ? 
      failedJourneys.map(f => `Customer ${f.customerIndex}: ${f.error || 'Journey incomplete'}`).slice(0, 3) : [];

    // Record transactions for volume-based chaos triggering
    try {
      recordTransaction(totalSuccessful);
      journeyLogger.log(`[journey-sim] 📊 Recorded ${totalSuccessful} transaction(s) for volume-based chaos triggering`);
    } catch (recordErr) {
      console.error('[journey-sim] ⚠️  Failed to record transactions (non-fatal):', recordErr.message);
    }

    // Capture field schema from first successful journey for the field repo
    try {
      const firstSuccess = results.find(c => c.status === 'completed' && c.additionalFields);
      if (firstSuccess) {
        const journeyObj = req.body.journey || req.body;
        captureFields(
          journeyObj.companyName || firstSuccess.companyName || 'DefaultCompany',
          journeyObj.journeyType || firstSuccess.journeyType || 'customer_journey',
          firstSuccess.additionalFields,
          stepData.map(s => s.serviceName).filter(Boolean),
          stepData.map(s => s.stepName).filter(Boolean)
        );
      }
    } catch (captureErr) {
      console.warn('[journey-sim] ⚠️  Field repo capture failed (non-fatal):', captureErr.message);
    }

    res.json({
      success: true,
      loadTestSummary: {
        customersProcessed: customers,
        successfulCustomers: totalSuccessful,
        failedCustomers: totalFailed,
        successRate: summary.successRate,
        averageCompletionTime: `${avgTime}ms`,
        averageStepsCompleted: avgSteps
      },
      correlationIds: correlationIds,
      errors: errorSummary,
      sampleJourney: journeyExample,
      detailedResults: results.map(customer => ({
        customerIndex: customer.customerIndex,
        correlationId: customer.correlationId,
        status: customer.status,
        completedSteps: customer.completedSteps,
        totalSteps: customer.totalSteps,
        totalTime: customer.totalTime
      }))
    });

  } catch (error) {
    console.error('[journey-sim] Multiple journeys simulation error:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Batch simulate: run the 6-step chained flow for multiple customers
router.post('/simulate-batch-chained', async (req, res) => {
  try {
    const {
      customers = 1,
      thinkTimeMs = 100,
      journey,
      aiJourney,
      steps: customSteps,
      companyName: bodyCompany,
      domain: bodyDomain,
      industryType: bodyIndustry,
      errorSimulationEnabled: _errorSimFlag3 = false
    } = req.body || {};

    // v2.6.6: Force-disable legacy error simulation
    const errorSimulationEnabled = false;

    // Enforce customer limit of 5
    const requestedCustomers = Number(customers || 1);
    if (requestedCustomers > 5) {
      return res.status(400).json({
        ok: false,
        error: `Customer limit exceeded. Maximum allowed: 5, requested: ${requestedCustomers}`,
        maxCustomers: 5,
        requestedCustomers: requestedCustomers
      });
    }

    const correlationId = req.correlationId;
    // Prefer journey payload then aiJourney
    const journeyObj = journey || aiJourney || {};

    // Build step data using the same logic as /simulate-journey
    let stepData = [];
    let stepsArray = null;
    if (journeyObj?.steps && Array.isArray(journeyObj.steps)) {
      stepsArray = journeyObj.steps;
    } else if (Array.isArray(customSteps)) {
      stepsArray = customSteps;
    }
    if (stepsArray) {
      stepData = stepsArray.map(step => {
        const stepName = step.stepName || step.name || step.step || step.title || 'UnknownStep';
        const description = step.description || step.action || step.summary || '';
        const category = step.category || step.type || step.phase || '';
        return {
          stepName,
          serviceName: getServiceNameFromStep(
            step.serviceName || generateDynamicServiceName(stepName, description, category, step),
            { description, category }
          ),
          description,
          category,
          originalStep: step
        };
      });
    } else {
      stepData = DEFAULT_JOURNEY_STEPS.map(name => ({ stepName: name, serviceName: null }));
    }

    const companyName = journeyObj.companyName || bodyCompany || 'DefaultCompany';
    const domain = journeyObj.domain || bodyDomain || inferDomain(journeyObj);
    const industryType = journeyObj.industryType || bodyIndustry || 'general';

    const stepCountBeforeNormalization = stepData.length;
    stepData = normalizeJourneyStepCount(stepData, {
      industryType,
      companyName,
      journeyType: journeyObj.journeyType,
      executionEngine: journeyObj.executionEngine || 'manual',
    });
    if (stepCountBeforeNormalization !== stepData.length) {
      journeyLogger.log(`[journey-sim] simulate-batch-chained normalized step count: ${stepCountBeforeNormalization} -> ${stepData.length}`);
    }

    // Compute per-step error plan
    const errorPlannedSteps = stepData.map(s => {
      const hint = s.originalStep?.errorHint || s.originalStep?.errorPlan;
      let plan = errorSimulationEnabled ? computeCustomerError(companyName, s.stepName) : { hasError: false };
      if (hint && typeof hint === 'object') {
        const typeFromHint = hint.type || hint.errorType;
        const statusFromHint = hint.httpStatus || hint.status;
        const likelihood = typeof hint.likelihood === 'number' ? Math.max(0, Math.min(1, hint.likelihood)) : null;
        const forced = hint.force === true;
        const shouldFail = forced ? true : (likelihood != null ? Math.random() < likelihood : null);
        if (shouldFail === true) {
          const chosenType = typeFromHint || plan.errorType || 'service_unavailable';
          const chosenStatus = statusFromHint || plan.httpStatus || 500;
          plan = {
            hasError: true,
            errorType: chosenType,
            httpStatus: chosenStatus,
            errorMessage: generateErrorMessage(chosenType, s.stepName),
            retryable: ![400, 404, 422].includes(Number(chosenStatus)),
            severity: Number(chosenStatus) >= 500 ? 'critical' : Number(chosenStatus) >= 400 ? 'warning' : 'info'
          };
        } else if (shouldFail === false) {
          plan = { hasError: false };
        }
      }
      return { ...s, ...plan };
    });

    // NOTE: Services are kept running between journeys for load testing
    // They only cleanup when "New Customer Journey" button is clicked (in other endpoints)

    // Ensure services running with correct context
    for (const s of errorPlannedSteps) {
      await ensureServiceRunning(s.stepName, {
        companyName,
        domain,
        industryType,
        createdByUserEmail: String(req.headers['x-user-email'] || req.body?.userEmail || '').trim().toLowerCase(),
        createdByUserName: String(req.headers['x-user-name'] || req.body?.userName || '').trim(),
        stepName: s.stepName,
        serviceName: s.serviceName,
        description: s.description,
        category: s.category,
      });
    }

    // Give time to boot
    await new Promise(r => setTimeout(r, 1000));

    let completed = 0;
    let failed = 0;
    const results = [];

    // Identify first step and its port
    const first = errorPlannedSteps[0];
    const firstPort = await getServicePort(first.stepName, companyName);

    for (let i = 0; i < requestedCustomers; i++) {
      try {
        // Debug the payload construction
        journeyLogger.log('[journey-sim] MULTI-JOURNEY PAYLOAD CONSTRUCTION:', {
          'req.body.additionalFields': JSON.stringify(req.body.additionalFields, null, 2),
          'req.body.customerProfile': JSON.stringify(req.body.customerProfile, null, 2),
          'req.body.traceMetadata': JSON.stringify(req.body.traceMetadata, null, 2),
          'journeyObj.additionalFields': JSON.stringify(journeyObj.additionalFields, null, 2),
          'journeyObj.customerProfile': JSON.stringify(journeyObj.customerProfile, null, 2),
          'journeyObj.traceMetadata': JSON.stringify(journeyObj.traceMetadata, null, 2)
        });
        
        // Create step-specific payload for chained batch - ONLY first step data
        const firstStepInfo = errorPlannedSteps[0];
        const payload = {
          // Journey metadata
          journeyId: `journey_${Date.now()}_${i}`,
          customerId: `customer_${Date.now()}_${i}`,
          correlationId,
          startTime: new Date().toISOString(),
          companyName,
          domain,
          industryType,
          
          // Current step specific data ONLY
          stepName: first.stepName,
          stepIndex: 1,
          totalSteps: errorPlannedSteps.length,
          stepDescription: firstStepInfo.description || '',
          stepCategory: firstStepInfo.category || '',
          thinkTimeMs,
          
          // Chain configuration - only include routing info for next step
          isChained: true,
          nextStepName: errorPlannedSteps.length > 1 ? errorPlannedSteps[1].stepName : null,
          nextStepService: errorPlannedSteps.length > 1 ? errorPlannedSteps[1].serviceName : null,
          
          // Error configuration for first step
          hasError: firstStepInfo.hasError,
          errorType: firstStepInfo.errorType,
          errorMessage: firstStepInfo.errorMessage,
          httpStatus: firstStepInfo.httpStatus,
          retryable: firstStepInfo.retryable,
          severity: firstStepInfo.severity,
          
          // Include full customer/business context in each trace
          additionalFields: req.body.additionalFields || journeyObj.additionalFields || {},
          customerProfile: req.body.customerProfile || journeyObj.customerProfile || {},
          traceMetadata: req.body.traceMetadata || journeyObj.traceMetadata || {},
          sources: journeyObj.sources || [],
          provider: journeyObj.provider || 'unknown'
        };
        
        journeyLogger.log('[journey-sim] FINAL PAYLOAD additionalFields:', JSON.stringify(payload.additionalFields, null, 2));
        journeyLogger.log('[journey-sim] FINAL PAYLOAD customerProfile:', JSON.stringify(payload.customerProfile, null, 2));
        journeyLogger.log('[journey-sim] FINAL PAYLOAD traceMetadata:', JSON.stringify(payload.traceMetadata, null, 2));
        const r = await callDynamicService(first.stepName, firstPort, payload, { 'x-correlation-id': correlationId });
        const isFailed = r?.status === 'failed' || (r?.httpStatus && r.httpStatus >= 400);
        if (isFailed) failed++; else completed++;
        if (i < 5) results.push({ index: i + 1, status: isFailed ? 'failed' : 'completed', service: first.serviceName, httpStatus: r?.httpStatus, error: r?.error });
      } catch (e) {
        failed++;
        if (i < 5) results.push({ index: i + 1, status: 'failed', error: e.message });
      }
      
      // Dynamic throttling based on customer count and current index (max 5 customers)
      let delay = 10; // Base delay
      const totalCustomers = requestedCustomers;
      
      if (totalCustomers > 3) {
        // For batches of 4-5 customers, use moderate throttling
        delay = 200 + (i * 100); // Progressive delay
      } else if (totalCustomers > 1) {
        // For batches of 2-3 customers, use light throttling
        delay = 100 + (i * 50);
      }
      
      journeyLogger.log(`[journey-sim] Customer ${i + 1}/${requestedCustomers}: Using ${delay}ms delay before next customer`);
      await new Promise(r => setTimeout(r, delay));
    }

    // Capture field schema for field repo from batch chained results
    try {
      const batchFields = req.body.additionalFields || journeyObj.additionalFields || {};
      if (Object.keys(batchFields).length > 0 && completed > 0) {
        captureFields(
          journeyObj.companyName || bodyCompany || 'DefaultCompany',
          journeyObj.journeyType || 'customer_journey',
          batchFields,
          stepData.map(s => s.serviceName).filter(Boolean),
          stepData.map(s => s.stepName).filter(Boolean)
        );
      }
    } catch (captureErr) {
      console.warn('[journey-sim] ⚠️  Field repo capture failed (non-fatal):', captureErr.message);
    }

    res.json({ ok: true, summary: { customers: requestedCustomers, completed, failed }, sample: results });
  } catch (e) {
    console.error('[journey-sim] simulate-batch-chained error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// NEW ENDPOINT: Single-step journey simulation
router.post('/simulate-single-step-journeys', async (req, res) => {
  journeyLogger.log('[journey-sim] Single-step journeys simulation called');
  try {
    const { 
      customers = 1,
      thinkTimeMs = 250,
      aiJourney,
      journey
    } = req.body || {};

    // Enforce customer limit of 5
    const requestedCustomers = Number(customers || 1);
    if (requestedCustomers > 5) {
      return res.status(400).json({
        ok: false,
        error: `Customer limit exceeded. Maximum allowed: 5, requested: ${requestedCustomers}`,
        maxCustomers: 5,
        requestedCustomers: requestedCustomers
      });
    }
    // Use aiJourney or journey
    const journeyObj = aiJourney || journey || {};
    
    journeyLogger.log('[journey-sim] SINGLE-STEP MODE: Creating individual traces for each step');
    
    if (!journeyObj.steps || !Array.isArray(journeyObj.steps)) {
      return res.status(400).json({ 
        ok: false, 
        error: 'Missing or invalid steps array in journey object' 
      });
    }

    const companyName = journeyObj.companyName || req.body.companyName || 'UnknownCompany';
    const correlationId = `single-step-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    
    const bodyDomain = req.body.domain;
    const bodyIndustry = req.body.industryType;
    const domain = journeyObj.domain || bodyDomain || inferDomain(journeyObj);
    const industryType = journeyObj.industryType || bodyIndustry || 'general';

    const stepData = journeyObj.steps.map((step, index) => ({ 
      ...step, 
      stepIndex: index + 1, 
      originalStep: step 
    }));

    let completed = 0;
    let failed = 0;
    const results = [];

    // Process each step as an individual journey/trace
    for (const step of stepData) {
      journeyLogger.log(`[journey-sim] SINGLE-STEP: Processing step ${step.stepName} as individual trace`);
      
      // Ensure service is running for this step
      const stepPort = await ensureServiceRunning(step.stepName, { 
        companyName, 
        domain, 
        industryType, 
        stepName: step.stepName, 
        serviceName: step.serviceName, 
        description: step.description, 
        category: step.category 
      });
      
      // Create individual customers for this step
      for (let i = 0; i < Number(customers || 0); i++) {
        const stepCorrelationId = `${correlationId}-${step.stepName}-${i}`;
        
        try {
          // Single-step payload - only contains this one step
          const payload = {
            companyName,
            domain,
            industryType,
            correlationId: stepCorrelationId,
            stepName: step.stepName,
            thinkTimeMs,
            steps: [step], // Only this single step
            additionalFields: req.body.additionalFields || journeyObj.additionalFields || {},
            customerProfile: req.body.customerProfile || journeyObj.customerProfile || {},
            traceMetadata: req.body.traceMetadata || journeyObj.traceMetadata || {},
            sources: journeyObj.sources || [],
            provider: journeyObj.provider || 'unknown',
            singleStepMode: true // Flag to indicate this is a single-step trace
          };
          
          journeyLogger.log(`[journey-sim] SINGLE-STEP: Calling ${step.stepName} with correlation ID: ${stepCorrelationId}`);
          
          const r = await callDynamicService(step.stepName, stepPort, payload, { 
            'x-correlation-id': stepCorrelationId 
          });
          
          const isFailed = r?.status === 'failed' || (r?.httpStatus && r.httpStatus >= 400);
          if (isFailed) failed++; else completed++;
          
          // Collect results for all single-step executions
          results.push({ 
            stepName: step.stepName,
            customerIndex: i + 1, 
            correlationId: stepCorrelationId,
            status: isFailed ? 'failed' : 'completed', 
            service: step.serviceName, 
            httpStatus: r?.httpStatus, 
            error: r?.error 
          });
          
        } catch (e) {
          failed++;
          results.push({ 
            stepName: step.stepName,
            customerIndex: i + 1, 
            correlationId: stepCorrelationId,
            status: 'failed', 
            error: e.message 
          });
        }
        
        // Small delay to avoid thundering herd
        await new Promise(r => setTimeout(r, 10));
      }
    }

    // Capture field schema for field repo from single-step results
    try {
      const ssFields = req.body.additionalFields || journeyObj.additionalFields || {};
      if (Object.keys(ssFields).length > 0 && completed > 0) {
        captureFields(
          journeyObj.companyName || req.body.companyName || 'DefaultCompany',
          journeyObj.journeyType || 'customer_journey',
          ssFields,
          stepData.map(s => s.serviceName).filter(Boolean),
          stepData.map(s => s.stepName).filter(Boolean)
        );
      }
    } catch (captureErr) {
      console.warn('[journey-sim] ⚠️  Field repo capture failed (non-fatal):', captureErr.message);
    }

    res.json({ 
      ok: true, 
      mode: 'single-step',
      summary: { 
        customers: Number(customers), 
        stepsProcessed: stepData.length,
        totalExecutions: stepData.length * Number(customers),
        completed, 
        failed 
      }, 
      results: results.slice(0, 20) // Limit results to prevent oversized response
    });
    
  } catch (e) {
    console.error('[journey-sim] simulate-single-step error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ============ CONTINUOUS GENERATION MANAGEMENT ============
// Get status of continuous generation for all companies
router.get('/continuous-generation/status', (req, res) => {
  try {
    const lrStatus = loadRunnerManager.getStatus();
    res.json({
      ok: true,
      method: 'LoadRunner',
      activeJourneys: Object.keys(lrStatus).length,
      journeys: lrStatus
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Stop continuous generation for a company
router.post('/continuous-generation/stop/:companyName', async (req, res) => {
  try {
    const { companyName } = req.params;
    const stopped = await loadRunnerManager.stopLoadTest(companyName);
    res.json({
      ok: true,
      stopped,
      company: companyName,
      message: stopped ? 'LoadRunner test stopped' : 'No active test found'
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Stop all continuous generation
router.post('/continuous-generation/stop-all', async (req, res) => {
  try {
    const stoppedCount = await loadRunnerManager.stopAllTests();
    res.json({
      ok: true,
      stopped: stoppedCount,
      message: `Stopped ${stoppedCount} LoadRunner test(s)`
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Initialize: Restore LoadRunner tests when module loads
loadRunnerManager.restoreActiveTests();

// Reset circuit breakers (admin endpoint)
router.post('/admin/reset-circuit-breakers', (req, res) => {
  const { serviceName } = req.body;
  
  if (serviceName) {
    // Reset specific service
    if (circuitBreakerState.has(serviceName)) {
      circuitBreakerState.delete(serviceName);
      journeyLogger.log(`[journey-sim] Circuit breaker reset for ${serviceName}`);
      res.json({ success: true, message: `Circuit breaker reset for ${serviceName}` });
    } else {
      res.json({ success: false, message: `No circuit breaker found for ${serviceName}` });
    }
  } else {
    // Reset all
    const count = circuitBreakerState.size;
    circuitBreakerState.clear();
    journeyLogger.log(`[journey-sim] All circuit breakers reset (${count} services)`);
    res.json({ success: true, message: `Reset ${count} circuit breaker(s)` });
  }
});

// Get circuit breaker status
router.get('/admin/circuit-breakers', (req, res) => {
  const breakers = [];
  for (const [serviceName, breaker] of circuitBreakerState.entries()) {
    breakers.push({
      serviceName,
      state: breaker.state,
      failureCount: breaker.failureCount,
      lastFailureTime: breaker.lastFailureTime ? new Date(breaker.lastFailureTime).toISOString() : null,
      threshold: breaker.threshold,
      timeout: breaker.timeout
    });
  }
  res.json({ breakers });
});

export default router;
