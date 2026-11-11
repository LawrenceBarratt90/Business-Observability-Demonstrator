const BUSINESS_CHAOS_CATALOG = {
  zero_order_total: {
    defaultField: 'orderTotal',
    businessImpact: 'revenue_loss',
    exceptionClass: 'ZeroOrderTotalBusinessRuleError',
    exceptionCategory: 'business_rule_violation',
    httpStatus: 422,
    apply(additionalFields, targetField, stepName, impact) {
      return {
        ...additionalFields,
        semanticFaultType: 'zero_order_total',
        semanticFaultField: targetField || 'orderTotal',
        semanticFaultValue: 0,
        semanticFaultStepName: stepName || null,
        semanticFaultBusinessImpact: impact || 'revenue_loss',
        semanticFaultExceptionClass: 'ZeroOrderTotalBusinessRuleError',
        semanticFaultExceptionMessage: `Business chaos injected zero order total at ${stepName || 'journey step'}`,
        semanticFaultExceptionCategory: 'business_rule_violation',
        semanticFaultEmitException: true,
        semanticFaultHttpStatus: 422,
        hasError: true,
        errorMessage: `Order total collapsed to 0 during ${stepName || 'journey step'}`,
        errorType: 'zero_order_total',
        orderTotal: 0,
        transactionValue: 0,
        taxAmount: 0,
        discountApplied: Object.prototype.hasOwnProperty.call(additionalFields || {}, 'discountApplied') ? 0 : additionalFields.discountApplied,
        shippingCost: Object.prototype.hasOwnProperty.call(additionalFields || {}, 'shippingCost') ? 0 : additionalFields.shippingCost,
        averageOrderValue: Object.prototype.hasOwnProperty.call(additionalFields || {}, 'averageOrderValue') ? 0 : additionalFields.averageOrderValue,
        revenuePerCustomer: Object.prototype.hasOwnProperty.call(additionalFields || {}, 'revenuePerCustomer') ? 0 : additionalFields.revenuePerCustomer,
      };
    },
  },
  stale_price: {
    defaultField: 'price',
    businessImpact: 'customer_trust',
    exceptionClass: 'StalePriceBusinessRuleError',
    exceptionCategory: 'pricing_integrity_violation',
    httpStatus: 409,
    apply(additionalFields, targetField, stepName, impact) {
      return {
        ...additionalFields,
        semanticFaultType: 'stale_price',
        semanticFaultField: targetField || 'price',
        semanticFaultValue: 'stale',
        semanticFaultStepName: stepName || null,
        semanticFaultBusinessImpact: impact || 'customer_trust',
        semanticFaultExceptionClass: 'StalePriceBusinessRuleError',
        semanticFaultExceptionMessage: `Business chaos injected stale pricing at ${stepName || 'journey step'}`,
        semanticFaultExceptionCategory: 'pricing_integrity_violation',
        semanticFaultEmitException: true,
        semanticFaultHttpStatus: 409,
        hasError: true,
        errorMessage: `Stale pricing detected during ${stepName || 'journey step'}`,
        errorType: 'stale_price',
        priceStatus: 'stale',
        priceAgeDays: 30,
        priceLastUpdated: '2024-01-01T00:00:00.000Z',
      };
    },
  },
  invalid_discount: {
    defaultField: 'discountApplied',
    businessImpact: 'margin_erosion',
    exceptionClass: 'InvalidDiscountBusinessRuleError',
    exceptionCategory: 'promotion_validation_failure',
    httpStatus: 422,
    apply(additionalFields, targetField, stepName, impact) {
      return {
        ...additionalFields,
        semanticFaultType: 'invalid_discount',
        semanticFaultField: targetField || 'discountApplied',
        semanticFaultValue: 150,
        semanticFaultStepName: stepName || null,
        semanticFaultBusinessImpact: impact || 'margin_erosion',
        semanticFaultExceptionClass: 'InvalidDiscountBusinessRuleError',
        semanticFaultExceptionMessage: `Business chaos injected invalid discount at ${stepName || 'journey step'}`,
        semanticFaultExceptionCategory: 'promotion_validation_failure',
        semanticFaultEmitException: true,
        semanticFaultHttpStatus: 422,
        hasError: true,
        errorMessage: `Invalid discount detected during ${stepName || 'journey step'}`,
        errorType: 'invalid_discount',
        discountApplied: 150,
        discountStatus: 'invalid',
        promotionValidation: 'failed',
      };
    },
  },
  inventory_mismatch: {
    defaultField: 'inventoryAvailable',
    businessImpact: 'conversion_drop',
    exceptionClass: 'InventoryMismatchBusinessRuleError',
    exceptionCategory: 'inventory_integrity_violation',
    httpStatus: 409,
    apply(additionalFields, targetField, stepName, impact) {
      return {
        ...additionalFields,
        semanticFaultType: 'inventory_mismatch',
        semanticFaultField: targetField || 'inventoryAvailable',
        semanticFaultValue: false,
        semanticFaultStepName: stepName || null,
        semanticFaultBusinessImpact: impact || 'conversion_drop',
        semanticFaultExceptionClass: 'InventoryMismatchBusinessRuleError',
        semanticFaultExceptionMessage: `Business chaos injected inventory mismatch at ${stepName || 'journey step'}`,
        semanticFaultExceptionCategory: 'inventory_integrity_violation',
        semanticFaultEmitException: true,
        semanticFaultHttpStatus: 409,
        hasError: true,
        errorMessage: `Inventory mismatch detected during ${stepName || 'journey step'}`,
        errorType: 'inventory_mismatch',
        inventoryAvailable: false,
        inventoryCount: 0,
        inventoryStatus: 'mismatch',
      };
    },
  },
  approval_mismatch: {
    defaultField: 'approvalStatus',
    businessImpact: 'compliance_risk',
    exceptionClass: 'ApprovalMismatchBusinessRuleError',
    exceptionCategory: 'approval_integrity_violation',
    httpStatus: 409,
    apply(additionalFields, targetField, stepName, impact) {
      return {
        ...additionalFields,
        semanticFaultType: 'approval_mismatch',
        semanticFaultField: targetField || 'approvalStatus',
        semanticFaultValue: 'mismatch',
        semanticFaultStepName: stepName || null,
        semanticFaultBusinessImpact: impact || 'compliance_risk',
        semanticFaultExceptionClass: 'ApprovalMismatchBusinessRuleError',
        semanticFaultExceptionMessage: `Business chaos injected approval mismatch at ${stepName || 'journey step'}`,
        semanticFaultExceptionCategory: 'approval_integrity_violation',
        semanticFaultEmitException: true,
        semanticFaultHttpStatus: 409,
        hasError: true,
        errorMessage: `Approval mismatch detected during ${stepName || 'journey step'}`,
        errorType: 'approval_mismatch',
        approvalStatus: 'approved',
        approvalValidation: 'failed',
        approvalSource: 'semantic_chaos',
      };
    },
  },
};

function normalizeBusinessChaosFaultType(faultType, targetField) {
  const normalizedFaultType = String(faultType || '').trim().toLowerCase();
  const normalizedTargetField = String(targetField || '').trim().toLowerCase();

  if (BUSINESS_CHAOS_CATALOG[normalizedFaultType]) {
    return normalizedFaultType;
  }
  if (normalizedFaultType === 'semantic_fault' && /ordertotal|order total|amount|checkout/.test(normalizedTargetField)) {
    return 'zero_order_total';
  }
  return '';
}

function getBusinessChaosDefinition(faultType, targetField) {
  const normalizedFaultType = normalizeBusinessChaosFaultType(faultType, targetField);
  return normalizedFaultType ? BUSINESS_CHAOS_CATALOG[normalizedFaultType] : null;
}

function applyBusinessChaosMutation({ additionalFields, faultType, targetField, stepName, impact }) {
  const normalizedFaultType = normalizeBusinessChaosFaultType(faultType, targetField);
  const definition = normalizedFaultType ? BUSINESS_CHAOS_CATALOG[normalizedFaultType] : null;
  if (!definition) {
    return { matchedFaultType: '', additionalFields };
  }
  return {
    matchedFaultType: normalizedFaultType,
    additionalFields: definition.apply(additionalFields || {}, targetField || definition.defaultField, stepName, impact || definition.businessImpact),
  };
}

module.exports = {
  BUSINESS_CHAOS_CATALOG,
  normalizeBusinessChaosFaultType,
  getBusinessChaosDefinition,
  applyBusinessChaosMutation,
};