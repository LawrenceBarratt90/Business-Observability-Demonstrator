const path = require('path');

// Shared wrapper for all dynamic journey step services.
const serviceName = process.env.SERVICE_NAME || process.argv[2] || 'unknown-service';
const stepName = process.env.STEP_NAME || 'UnknownStep';

process.env.SERVICE_NAME = serviceName;
process.title = serviceName;

const { createStepService } = require('./dynamic-step-service.js');

if (typeof createStepService !== 'function') {
  throw new Error('dynamic-step-service.createStepService is not available');
}

createStepService(serviceName, stepName);