import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const require = createRequire(import.meta.url);
const runtime = require('./runtime/dynamic-step-service.js');

export const createStepService = runtime.createStepService;
export default runtime;

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile && currentFile === invokedFile) {
  const serviceName = process.env.SERVICE_NAME || process.argv[2] || 'DynamicService';
  const stepName = process.env.STEP_NAME || process.argv[3] || 'DefaultStep';
  createStepService(serviceName, stepName);
}
