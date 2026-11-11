import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const runtime = require('./runtime/dynatrace-error-helper.js');

export const TracedError = runtime.TracedError;
export const ChaosError = runtime.ChaosError;
export const ServiceUnavailableError = runtime.ServiceUnavailableError;
export const ServiceTimeoutError = runtime.ServiceTimeoutError;
export const ConnectionRefusedError = runtime.ConnectionRefusedError;
export const InternalServiceError = runtime.InternalServiceError;
export const withErrorTracking = runtime.withErrorTracking;
export const errorHandlingMiddleware = runtime.errorHandlingMiddleware;
export const simulateRandomError = runtime.simulateRandomError;
export const checkForStepError = runtime.checkForStepError;
export const markSpanAsFailed = runtime.markSpanAsFailed;
export const reportError = runtime.reportError;
export const sendErrorEvent = runtime.sendErrorEvent;
export const sendFeatureFlagCustomEvent = runtime.sendFeatureFlagCustomEvent;
export const addCustomAttributes = runtime.addCustomAttributes;
export default runtime;
