import { createRequire } from 'module';

const require = createRequire(import.meta.url);

// Runtime module starts the service as a side effect.
require('./runtime/DataPersistenceService.js');
