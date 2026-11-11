#!/usr/bin/env node

const http = require('http');

const BASE_URL = process.env.BIZOBS_BASE_URL || 'http://127.0.0.1:8080';
const MAX_ATTEMPTS = Number(process.env.CHAOS_MAX_ATTEMPTS || 16);
const INJECT_INTENSITY = Number(process.env.CHAOS_TEST_INTENSITY || 9);
const INJECT_DURATION_SECONDS = Number(process.env.CHAOS_TEST_DURATION_SECONDS || 180);

const CASES = [
  {
    name: 'approval-decision-semantic-fault',
    target: 'ApprovalDecision',
    payload: {
      journey: {
        companyName: 'BMW',
        domain: 'https://finance.bmw.com',
        industryType: 'Financial Services',
        journeyType: 'Finance Application',
        steps: [
          {
            stepName: 'ApprovalDecision',
            serviceName: 'ApprovalDecisionService',
            category: 'Decisioning',
          },
        ],
      },
      chained: false,
    },
    expected: {
      errorType: 'approval_mismatch',
      httpStatus: 409,
      semanticFaultType: 'approval_mismatch',
      semanticFaultExceptionClass: 'ApprovalMismatchBusinessRuleError',
      messageIncludes: 'Approval mismatch',
    },
  },
  {
    name: 'product-availability-semantic-fault',
    target: 'ProductAvailabilityCheck',
    payload: {
      journey: {
        companyName: 'Smyths Toys',
        domain: 'https://www.smythstoys.com',
        industryType: 'Retail',
        journeyType: 'Click and Collect',
        steps: [
          {
            stepName: 'ProductAvailabilityCheck',
            serviceName: 'ProductAvailabilityCheckService',
            category: 'Fulfilment',
          },
        ],
      },
      chained: false,
    },
    expected: {
      errorType: 'inventory_mismatch',
      httpStatus: 409,
      semanticFaultType: 'inventory_mismatch',
      semanticFaultExceptionClass: 'InventoryMismatchBusinessRuleError',
      messageIncludes: 'Inventory mismatch',
    },
  },
  {
    name: 'checkout-payment-semantic-fault',
    target: 'CheckoutAndPayment',
    payload: {
      journey: {
        companyName: 'Smyths Toys',
        domain: 'https://www.smythstoys.com',
        industryType: 'Retail',
        journeyType: 'Click and Collect',
        steps: [
          {
            stepName: 'CheckoutAndPayment',
            serviceName: 'CheckoutAndPaymentService',
            category: 'Checkout',
          },
        ],
      },
      chained: false,
    },
    expected: {
      errorType: 'zero_order_total',
      httpStatus: 422,
      semanticFaultType: 'zero_order_total',
      semanticFaultExceptionClass: 'ZeroOrderTotalBusinessRuleError',
      messageIncludes: 'Order total',
    },
  },
  {
    name: 'promotion-validation-semantic-fault',
    target: 'PromotionValidation',
    payload: {
      journey: {
        companyName: 'Smyths Toys',
        domain: 'https://www.smythstoys.com',
        industryType: 'Retail',
        journeyType: 'Click and Collect',
        steps: [
          {
            stepName: 'PromotionValidation',
            serviceName: 'PromotionValidationService',
            category: 'Promotions',
          },
        ],
      },
      chained: false,
    },
    expected: {
      errorType: 'invalid_discount',
      httpStatus: 422,
      semanticFaultType: 'invalid_discount',
      semanticFaultExceptionClass: 'InvalidDiscountBusinessRuleError',
      messageIncludes: 'Invalid discount',
    },
  },
];

function requestJson(method, path, body) {
  const url = new URL(path, BASE_URL);
  const payload = body ? JSON.stringify(body) : null;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 20000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, data: data ? JSON.parse(data) : {} });
          } catch (error) {
            reject(new Error(`Invalid JSON from ${method} ${path}: ${error.message}`));
          }
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout for ${method} ${path}`));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function getFirstStep(result) {
  return result?.data?.journey?.steps?.[0] || null;
}

function isFailedStep(step) {
  return !!step && (step.status === 'failed' || Number(step.httpStatus || 0) >= 400);
}

function validateStep(step, expected) {
  const additional = step.additionalFields || {};
  const semantic = step.semanticFault || {};

  const issues = [];

  if (step.errorType !== expected.errorType) {
    issues.push(`errorType expected=${expected.errorType} actual=${step.errorType}`);
  }

  if (Number(step.httpStatus || 0) !== Number(expected.httpStatus)) {
    issues.push(`httpStatus expected=${expected.httpStatus} actual=${step.httpStatus}`);
  }

  if (semantic.type !== expected.semanticFaultType) {
    issues.push(`semanticFault.type expected=${expected.semanticFaultType} actual=${semantic.type}`);
  }

  if (additional.semanticFaultExceptionClass !== expected.semanticFaultExceptionClass) {
    issues.push(
      `additionalFields.semanticFaultExceptionClass expected=${expected.semanticFaultExceptionClass} actual=${additional.semanticFaultExceptionClass}`
    );
  }

  const topMessage = String(step.errorMessage || step.error || '');
  if (!topMessage.toLowerCase().includes(String(expected.messageIncludes).toLowerCase())) {
    issues.push(`error message missing fragment "${expected.messageIncludes}"; actual="${topMessage}"`);
  }

  return {
    ok: issues.length === 0,
    issues,
    snapshot: {
      status: step.status,
      httpStatus: step.httpStatus,
      errorType: step.errorType,
      errorMessage: step.errorMessage,
      error: step.error,
      semanticFault: step.semanticFault || null,
      additionalFields: {
        errorType: additional.errorType,
        errorMessage: additional.errorMessage,
        httpStatus: additional.httpStatus,
        semanticFaultType: additional.semanticFaultType,
        semanticFaultExceptionClass: additional.semanticFaultExceptionClass,
        semanticFaultExceptionCategory: additional.semanticFaultExceptionCategory,
      },
    },
  };
}

async function runCase(testCase) {
  await requestJson('POST', '/api/gremlin/revert-all', {});
  await requestJson('DELETE', `/api/feature_flag/service/${encodeURIComponent(testCase.target)}`);

  await requestJson('POST', '/api/gremlin/inject', {
    type: 'enable_errors',
    target: testCase.target,
    intensity: INJECT_INTENSITY,
    duration: INJECT_DURATION_SECONDS,
  });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const response = await requestJson('POST', '/api/journey-simulation/simulate-journey', testCase.payload);
    const step = getFirstStep(response);

    if (!isFailedStep(step)) {
      continue;
    }

    const verdict = validateStep(step, testCase.expected);
    return { attempt, ...verdict };
  }

  return {
    ok: false,
    attempt: MAX_ATTEMPTS,
    issues: [`No failed step observed in ${MAX_ATTEMPTS} attempts`],
    snapshot: null,
  };
}

async function main() {
  const started = Date.now();
  console.log(`Chaos regression started against ${BASE_URL}`);
  const results = [];

  try {
    for (const testCase of CASES) {
      console.log(`\n[CASE] ${testCase.name}`);
      const result = await runCase(testCase);
      results.push({ name: testCase.name, ...result });
      if (result.ok) {
        console.log(`PASS in attempt ${result.attempt}`);
      } else {
        console.log(`FAIL after attempt ${result.attempt}`);
        for (const issue of result.issues) {
          console.log(` - ${issue}`);
        }
      }
    }
  } finally {
    try {
      await requestJson('POST', '/api/gremlin/revert-all', {});
    } catch (_) {}
  }

  const failed = results.filter((item) => !item.ok);
  const durationSec = ((Date.now() - started) / 1000).toFixed(1);

  console.log('\nSummary');
  for (const row of results) {
    console.log(` - ${row.ok ? 'PASS' : 'FAIL'} ${row.name} (attempt=${row.attempt})`);
  }
  console.log(`Duration: ${durationSec}s`);

  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`Chaos regression crashed: ${error.message}`);
  process.exit(1);
});
