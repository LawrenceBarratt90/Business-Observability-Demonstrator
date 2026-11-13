import assert from 'node:assert/strict';
import { requestBodyForEvent, stepFailed } from './event-body.js';
const req = { journey: { companyName: 'T' }, hasError: false };
assert.equal(requestBodyForEvent(req, { status: 'success' }, 200).hasError, false);          // healthy stays false
assert.equal(requestBodyForEvent(req, { status: 'error' }, 200).hasError, true);             // error status
assert.equal(requestBodyForEvent(req, { chaosOutcome: true }, 500).hasError, true);          // chaos
assert.equal(requestBodyForEvent(req, {}, 503).hasError, true);                              // HTTP failure
assert.equal(requestBodyForEvent(req, { status: 'success' }, 200), req);                     // no copy when healthy
assert.equal(req.hasError, false);                                                           // input never mutated
assert.equal(requestBodyForEvent(undefined, { status: 'error' }, 500).hasError, true);       // missing request body
assert.equal(stepFailed(undefined, 200), false);
console.log('event-body tests passed');
