import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const runtime = require('./runtime/service-runner.js');

export const createService = runtime.createService;
export default runtime;
