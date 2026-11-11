/**
 * Startup Initializer
 * 
 * Automatically starts default company services on server startup.
 * This ensures the app is "fully online" with services ready when needed.
 * 
 * Services start on-demand when their journeys are triggered.
 * Default journeys are triggered at startup to warm up the system.
 */

import http from 'http';

const DEFAULT_COMPANIES = [
  { name: 'RetailChain', journey: 'retail-purchase', config: 'config-retail-purchase-journey.json' },
  { name: 'FinancialServices', journey: 'financial-account', config: 'config-financial-services-account-opening.json' },
  { name: 'HealthcareProvider', journey: 'healthcare-patient', config: 'config-healthcare-patient-registration.json' }
];

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

export async function initializeDefaultServices(apiPort = 8080, options = {}) {
  console.log('\n🚀 [Startup Initializer] Starting default company services...');
  const skipCompanies = new Set(
    Array.isArray(options?.skipCompanies)
      ? options.skipCompanies.map((name) => String(name || '').trim().toLowerCase()).filter(Boolean)
      : []
  );
  
  // Wait for API to be ready
  let apiReady = false;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(`http://localhost:${apiPort}/api/health`);
      if (response.ok) {
        apiReady = true;
        console.log(`✅ [Startup Initializer] API ready on port ${apiPort}`);
        break;
      }
    } catch (e) {
      console.log(`⏳ [Startup Initializer] API not ready (attempt ${attempt}/${MAX_RETRIES}), waiting...`);
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
  
  if (!apiReady) {
    console.warn(`⚠️ [Startup Initializer] API not responding after ${MAX_RETRIES} attempts, skipping initialization`);
    return;
  }
  
  // Trigger journeys for default companies
  const results = [];
  for (const company of DEFAULT_COMPANIES) {
    if (skipCompanies.has(company.name.toLowerCase())) {
      console.log(`⏭️ [Startup Initializer] Skipping ${company.name} (company has dormant services)`);
      results.push({ company: company.name, status: 'skipped-dormant' });
      continue;
    }

    try {
      console.log(`📊 [Startup Initializer] Triggering journey for ${company.name}...`);
      
      const response = await fetch(`http://localhost:${apiPort}/api/journey-simulation/simulate-journey`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: company.name,
          journeyType: company.journey,
          autoTriggered: true,
          steps: [
            { stepIndex: 1, stepName: 'Browse', serviceName: `${company.name}Service1`, category: 'Acquisition' },
            { stepIndex: 2, stepName: 'Interact', serviceName: `${company.name}Service2`, category: 'Fulfilment' },
            { stepIndex: 3, stepName: 'Complete', serviceName: `${company.name}Service3`, category: 'Revenue' }
          ]
        })
      });
      
      if (response.ok) {
        const data = await response.json();
        console.log(`✅ [Startup Initializer] Journey triggered for ${company.name}`);
        results.push({ company: company.name, status: 'success' });
      } else {
        console.warn(`⚠️ [Startup Initializer] Journey trigger failed for ${company.name}: HTTP ${response.status}`);
        results.push({ company: company.name, status: 'failed', code: response.status });
      }
    } catch (error) {
      console.warn(`⚠️ [Startup Initializer] Error triggering journey for ${company.name}:`, error.message);
      results.push({ company: company.name, status: 'error', message: error.message });
    }
  }
  
  const successful = results.filter(r => r.status === 'success').length;
  console.log(`\n✨ [Startup Initializer] Initialization complete: ${successful}/${DEFAULT_COMPANIES.length} companies initialized`);
  console.log(`   Services will start on-demand as journeys are processed\n`);
  
  return results;
}

/**
 * Health check to verify default services are running
 * Used by external health monitoring
 */
export async function checkDefaultServicesHealth(apiPort = 8080) {
  try {
    const response = await fetch(`http://localhost:${apiPort}/api/health/detailed`);
    const health = await response.json();
    
    return {
      status: health.serviceStatus?.activeServices > 0 ? 'healthy' : 'initializing',
      activeServices: health.serviceStatus?.activeServices || 0,
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    return {
      status: 'error',
      message: error.message,
      timestamp: new Date().toISOString()
    };
  }
}
