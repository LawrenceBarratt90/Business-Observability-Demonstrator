import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const runtime = require('./runtime/child-caller.js');

export const SERVICE_PORTS = runtime.SERVICE_PORTS;
export const getServiceNameFromStep = runtime.getServiceNameFromStep;
export const getServicePortFromStep = runtime.getServicePortFromStep;
export const callService = runtime.callService;
export default runtime;
