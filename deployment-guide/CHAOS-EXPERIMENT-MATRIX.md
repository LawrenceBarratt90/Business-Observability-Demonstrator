# Chaos Experiment Matrix

## Purpose

Define repeatable chaos experiments with expected technical and business outcomes.

## Execution Command

Run the automated semantic fidelity regression:

```bash
npm run test:chaos-regression
```

Run with automatic local server startup (recommended for CI and pre-deploy checks):

```bash
npm run test:chaos-regression:gate
```

Optional variables:

- `BIZOBS_BASE_URL` default `http://127.0.0.1:8080`
- `CHAOS_MAX_ATTEMPTS` default `16`
- `CHAOS_TEST_INTENSITY` default `9`
- `CHAOS_TEST_DURATION_SECONDS` default `180`

## CI Automation

GitHub Actions workflow [chaos-regression.yml](../.github/workflows/chaos-regression.yml) runs on push and pull requests to `main`.

Pipeline steps:

1. Install dependencies.
2. Build agents.
3. Run `npm run test:chaos-regression:gate`.

To enforce this as a required branch check on `main`, run:

```bash
GH_ADMIN_TOKEN=<github_pat_with_repo_admin_scope> bash scripts/set-branch-protection.sh
```

## Matrix

| ID | Journey | Step Target | Chaos Type | Expected Exception Class | Expected Top-Level Error Type | Expected HTTP | Business Impact | Required Evidence |
|---|---|---|---|---|---|---|---|---|
| CE-001 | Finance Application | ApprovalDecision | enable_errors (semantic) | ApprovalMismatchBusinessRuleError | approval_mismatch | 409 | compliance_risk | Journey response fields + service exception trace + semantic_business_fault event |
| CE-002 | Click and Collect | ProductAvailabilityCheck | enable_errors (semantic) | InventoryMismatchBusinessRuleError | inventory_mismatch | 409 | conversion_drop | Journey response fields + service exception trace + semantic_business_fault event |
| CE-003 | Checkout / Payment | CheckoutAndPayment | enable_errors (semantic) | ZeroOrderTotalBusinessRuleError | zero_order_total | 422 | revenue_loss | Journey response fields + service exception trace + semantic_business_fault event |
| CE-004 | Promotion Validation | PromotionValidation | enable_errors (semantic) | InvalidDiscountBusinessRuleError | invalid_discount | 422 | margin_erosion | Journey response fields + service exception trace + semantic_business_fault event |

## Pass Criteria

For each experiment run:

1. Chaos injection is active for the intended step or service target.
2. First failed journey step preserves semantic business fault details at top-level response fields (`errorType`, `errorMessage`, `httpStatus`).
3. `semanticFault.type` and `additionalFields.semanticFaultExceptionClass` match the matrix expectation.
4. Service trace contains matching exception class and failure status.
5. Revert clears active faults.

## Failure Triage

If top-level response regresses to generic `service_unavailable`:

1. Check step payload includes `chaosManagedByService`.
2. Check runtime merges semantic fields from `/api/feature_flag` before semantic exception evaluation.
3. Check chaos recipe sent `semanticFault*` keys in the per-service override.
