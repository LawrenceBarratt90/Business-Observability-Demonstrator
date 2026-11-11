/**
 * Copilot Prompt Templates for Business Observability Journey Generation
 * 
 * These prompts guide GitHub Copilot to generate realistic customer journeys
 * with proper business events, revenue tracking, and observability metrics.
 */

export type JourneyPromptMode = 'manual' | 'agentic';

export interface PromptVariables {
  companyName: string;
  domain: string;
  requirements?: string;
  industryHint?: string;
  journeyName?: string;
  journeyId?: string;
  journeyStartDate?: string;
  faultType?: string;
  faultStepHint?: string;
  customerSegment?: string;
  journeyMode?: JourneyPromptMode;
}

const getJourneyModeInstructions = (journeyMode: JourneyPromptMode = 'manual') => {
  if (journeyMode === 'agentic') {
    return {
      label: 'agentic',
      why: 'This journey should represent an AI-first customer flow. Keep it shorter, decision-driven, and focused on a single agentic AI orchestration path instead of a long manual sequence of service steps. The goal is to show how an Ollama-assisted AI workflow can reason, route, and act with a compact, high-value sequence, while preserving the same journey JSON contract and downstream observability model.',
      extra: '\n\n💡 OPTIONAL AI REVAMP: If a single agentic AI journey is more relevant than the base flow, compress the journey into a focused AI-led path that highlights decision-making, context gathering, routing, and execution, while still preserving the same JSON schema, business events, and Dynatrace traceability model. Keep the output compatible with the downstream simulator and do not add unsupported fields.',
    };
  }

  return {
    label: 'manual',
    why: 'This journey should represent a traditional manual customer flow. Keep it longer, more step-by-step, and explicit, matching a classic Node.js orchestration pattern with clear sequential service execution, business-state transitions, and full traceability through the application runtime.',
    extra: '',
  };
};

export const generateCsuitePrompt = (variables: PromptVariables): string => {
  const { companyName, domain, requirements, industryHint, journeyMode = 'manual' } = variables;
  const mode = getJourneyModeInstructions(journeyMode);
  
  const requirementsBlock = requirements?.trim()
    ? `\n\n🎯 **USER-SPECIFIED FOCUS AREA:** "${requirements.trim()}"
The user has specifically requested journeys related to "${requirements.trim()}". Your analysis MUST prioritize this area. The Critical User Journeys and Journey Classification sections should focus on journeys directly related to "${requirements.trim()}" for ${companyName}. If the company doesn't obviously have this type of journey, creatively interpret how their business model connects to it.\n`
    : '';

  const industryHintBlock = industryHint?.trim()
    ? `\n\n📌 **INDUSTRY HINT:** "${industryHint.trim()}"\nUse this hint when classifying the business model and naming journeys if the domain is ambiguous.\n`
    : '';

  return `${companyName} at ${domain} is the focus for this chat.${requirementsBlock}${industryHintBlock}

JourneyMode: ${mode.label}
Why: ${mode.why}

You are a Business Observability specialist creating realistic customer journey simulations for application monitoring and business analytics platforms.

Your goal is to analyze ${companyName}'s digital business model to create accurate observability scenarios with proper business events, revenue tracking, and customer experience metrics that would be monitored in production.

Focus on ${companyName}'s digital touchpoints and business-critical user flows that generate measurable business outcomes. Analyze their:

**DIGITAL BUSINESS ARCHITECTURE:**
1. **Primary Revenue Streams**: What are their main monetization methods and typical transaction values?
2. **Critical User Journeys**: What are the 3 most important customer flows that drive revenue?
3. **Journey Classification**: What specific industry type and concise journey names describe their flows (e.g. "Trial Signup", "Purchase Journey")?
4. **Technology Stack**: What platforms, APIs, and services likely power their digital experience?

**OBSERVABILITY REQUIREMENTS:**
1. **Business Events**: What key business moments should be tracked (purchases, signups, upgrades, cancellations)?
2. **Revenue Attribution**: How do customer actions translate to measurable business value?
3. **Experience Metrics**: What user experience indicators impact their business outcomes?

**MONITORING PRIORITIES:**
1. **Performance Impact**: Which slow services would hurt their revenue most?
2. **Error Consequences**: What failures would cause immediate business loss?
3. **Conversion Tracking**: What steps in their funnel need observability data?

**BUSINESS FAULT TAXONOMY:**
1. **Semantic Faults**: What business-state defects should be tracked beyond HTTP errors (for example zero order total, stale price, invalid discount, inventory mismatch, approval mismatch)?
2. **Impacted Fields**: Which business fields would prove the fault occurred in telemetry and business events?
3. **Business Impact**: How would each fault affect revenue, conversion, compliance, or customer trust?
4. **Journey Step Mapping**: At which step would each fault be introduced or observed?

Return a structured analysis focusing on:
- Specific business events that need monitoring
- Revenue impact of different user actions
- Technology dependencies that affect customer experience
- Realistic conversion rates and transaction values for their industry
- Key performance indicators that matter for their business model
- Concrete business-fault patterns the platform should preserve and later filter into simulations

Base your analysis on publicly available information about ${companyName}'s business model, but focus on practical observability scenarios rather than generic business strategy.

⚠️ IMPORTANT: Respond in natural language prose — use clear headings, bullet points, and readable paragraphs. Do NOT return JSON. This analysis will be read by executives and stakeholders, so make it professional and easy to understand.

🎯 **CRITICAL FINAL SECTION** (must be included exactly as specified):

## Recommended Journey Candidates

- [Journey Name 1]
- [Journey Name 2]
- [Journey Name 3]

Rules for this section:
- Return exactly 3 bullet items only
- Each item must be a short journey name (2-6 words)
- No descriptions, no explanatory text, no colons, no quoted examples
- Journey names must be specific to ${companyName} and its industry
- Each journey name must represent a different business flow or customer intent
- Do not reuse the same disruption theme, channel, or service area across the 3 names
- Make the 3 candidates meaningfully different from one another, even if they sit in the same industry

These 3 names will be extracted directly and shown in the journey picker.`;
};

export const generateJourneyPrompt = (variables: PromptVariables): string => {
  const {
    companyName,
    domain,
    requirements,
    journeyName,
    journeyId,
    journeyStartDate,
    faultType,
    faultStepHint,
    customerSegment,
    journeyMode = 'manual',
  } = variables;
  const mode = getJourneyModeInstructions(journeyMode);
  const cleanDomain = domain.replace(/^https?:\/\//, '').replace(/^www\./, '');
  const safeCompanyName = companyName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const selectedJourneyName = (journeyName || requirements || 'Standard customer journey').trim();

  const now = new Date();
  const runYear = String(now.getUTCFullYear());
  const defaultStartDate = `${runYear}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}T00:00:00.000Z`;
  const resolvedJourneyStartDate = (journeyStartDate || defaultStartDate).trim();
  const resolvedJourneyId = (journeyId || `journey_${safeCompanyName}_${runYear}`).trim();
  const resolvedFaultType = (faultType || '[zero_order_total|stale_price|invalid_discount|inventory_mismatch|approval_mismatch]').trim();
  const faultStepHintLine = faultStepHint?.trim()
    ? `, ideally at ${faultStepHint.trim()}`
    : '';
  const resolvedCustomerSegment = (customerSegment || `[High-value|Standard|New - based on ${companyName}'s segmentation]`).trim();
  
  return `Create a business observability customer journey JSON for ${companyName} (${domain}) based on your previous analysis.

JourneyMode: ${mode.label}
Why: ${mode.why}

🎯 SPECIFIC JOURNEY REQUIREMENTS: "${selectedJourneyName}"

Inject exactly one business fault: ${resolvedFaultType}${faultStepHintLine}.

The journey must be one distinct scenario, not a generic template repeated from other options. Choose the most specific business flow implied by the requirements and make every field consistent with that one scenario.

The customer journey MUST model the exact observability scenario described above. Design realistic business events, user interactions, and measurable outcomes that would appear in application monitoring dashboards and business analytics platforms.

⚠️ CRITICAL: Must include duration fields and business value tracking or response will be rejected ⚠️

Return JSON with this structure:
{
  "journey": {
    "companyName": "${companyName}",
    "domain": "${domain}",
    "industryType": "[Use industry from C-suite analysis]",
    "journeyType": "[Concise 2-3 word name matching ${selectedJourneyName}]",
    "journeyDetail": "[Same as journeyType - concise 2-3 word description]",
    "journeyId": "${resolvedJourneyId}",
    "journeyStartTime": "${resolvedJourneyStartDate}",
    "executionEngine": "${journeyMode === 'agentic' ? 'agentic' : 'manual'}",
    "steps": [
      {
        "stepIndex": 1,
        "stepName": "[IndustrySpecificStepName]",
        "serviceName": "${journeyMode === 'agentic' ? '[IndustrySpecificStepNameService]_AgenticAI' : '[IndustrySpecificStepNameService]'}",
        "description": "[What happens in this step]",
        "category": "[StepCategory]",
        "timestamp": "${resolvedJourneyStartDate}",
        "estimatedDuration": 12,
        "businessRationale": "[Why this duration for this industry]",
        "chaosDirective": {
          "faultType": "[dependency_timeout|increase_error_rate|slow_responses|disable_cache|enable_errors|zero_order_total|stale_price|invalid_discount|inventory_mismatch|approval_mismatch]",
          "targetService": "[ServiceName to break]",
          "impact": "[customer_blocker|conversion_drag|trust_breaker|data_corruption]",
          "targetField": "[optional business field like orderTotal|price|discount|approvalStatus]"
        },
        "substeps": [
          {"substepName": "[substep description]", "duration": 4},
          {"substepName": "[substep description]", "duration": 8}
        ]${journeyMode === 'agentic' ? `,
        "aiPromptVariants": [
          {"style": "decision-focused", "promptTemplate": "[First-person instruction telling an AI agent it IS {serviceName} for {companyName}'s {journeyType} journey and must reason through {task} for {customerId}, written in a decision/reasoning voice — 2-3 sentences, keep the literal {placeholders}]", "genericResponseTemplate": "[One example outcome sentence in this decision-focused voice mentioning {actionPhrase}]"},
          {"style": "risk-focused", "promptTemplate": "[Same instruction restated in a risk-and-compliance voice, emphasising what could go wrong with {task} for {customerId} — 2-3 sentences, keep the literal {placeholders}]", "genericResponseTemplate": "[One example outcome sentence in this risk-focused voice mentioning {actionPhrase}]"},
          {"style": "efficiency-focused", "promptTemplate": "[Same instruction restated in a speed/efficiency voice, emphasising fast, accurate completion of {task} for {customerId} — 2-3 sentences, keep the literal {placeholders}]", "genericResponseTemplate": "[One example outcome sentence in this efficiency-focused voice mentioning {actionPhrase}]"}
        ]` : ''}
      }
    ],
    "objectiveContract": {
      "customer": {
        "name": "${companyName}",
        "domain": "${domain}",
        "vertical": "[Specific vertical such as retail, manufacturing, pharmaceuticals, financial_services]",
        "horizontal": "[Specific journey archetype such as checkout, onboarding, fulfillment, approval]"
      },
      "journey": {
        "name": "[Concise journey name matching journeyType]",
        "type": "[Specific journey archetype such as checkout, onboarding, fulfillment, approval]",
        "businessGoal": "[One sentence business outcome this journey protects]",
        "criticality": "[medium|high]"
      },
      "businessObjectives": [
        {
          "objectiveId": "[short objective id]",
          "kpi": "[business KPI like conversion_rate, revenue_per_minute, batches_released_per_day]",
          "targetDirection": "[up|down|maintain]",
          "priority": 1
        }
      ],
      "criticalSteps": ["[Must match actual stepName values]"],
      "failureModes": ["[dependency_timeout, stale_data, duplicate_event, auth_expiry, approval_delay, zero_order_total, stale_price, invalid_discount, inventory_mismatch, etc.]"],
      "businessFaults": [
        {
          "faultType": "${resolvedFaultType}",
          "impactedField": "[orderTotal|price|discount|inventoryAvailable|approvalStatus]",
          "businessImpact": "[revenue_loss|conversion_drop|compliance_risk|customer_trust]",
          "stepName": "[actual stepName if known]"
        }
      ],
      "riskPolicy": {
        "tier": "[tier1 or tier2]",
        "requiresApproval": false,
        "maxBlastRadius": "single_service",
        "maxTrafficPercent": 20
      },
      "observabilityRequirements": {
        "requiredSignals": ["[APM, BizEvents, logs, traces, lifecycle event signals]"],
        "mustCorrelateBusinessToTechnical": true
      },
      "chaosObjectiveInputs": {
        "allowedScenarios": ["[dependency_timeout_storm, latency_brownout, increase_error_rate, disable_cache, disable_circuit_breaker, enable_errors]"],
        "preferredMode": "objective-driven"
      }
    }
  },
  "customerProfile": {
    "userId": "user_${safeCompanyName}_001",
    "email": "testuser@${cleanDomain}",
    "userSegment": "${resolvedCustomerSegment}",
    "digitalBehaviorPattern": "[How they typically interact with ${companyName}]",
    "businessValueTier": "[Revenue potential of this user type]",
    "experienceExpectations": "[Performance and UX standards they expect]",
    "conversionLikelihood": "[Probability of completing business goal]",
    "technologyProfile": "[Device preferences, browser, connectivity affecting UX]"
  },
  "traceMetadata": {
    "correlationId": "trace_${safeCompanyName}_${runYear}",
    "sessionId": "session_${safeCompanyName}_001",
    "businessContext": {
      "campaignSource": "[e.g. Organic Search, Paid Search, Social Media]",
      "customerSegment": "[e.g. premium, standard, enterprise]",
      "businessValue": "[e.g. £1,250]",
      "revenueImpact": "[e.g. £450 per customer]",
      "transactionAmount": "[e.g. £89.99]"
    }
  },
  "additionalFields": {
    "<<DYNAMICALLY GENERATE 20-40 fields based on your C-suite analysis, the industry, and this specific journey. Each field name should be camelCase. Use your knowledge of ${companyName}'s business model to create fields that would appear in real observability dashboards.

FIELD TYPE MIX — use all of these where applicable:
- REVENUE: numeric currency values (e.g. transactionValue: 67.49)
- METRIC: numeric decimals/integers for rates, scores, percentages (e.g. conversionRate: 0.72, netPromoterScore: 65)
- STRING: descriptive text, categories, statuses (e.g. loyaltyStatus: 'vip', pricingTier: 'Gold')
- PRODUCT ARRAYS: arrays of product names, SKUs, prices, and categories that represent the items in this journey (e.g. productName: ['Widget Pro', 'Widget Lite'], productSKU: ['SKU-WP-001', 'SKU-WL-002'], productPrice: [29.99, 19.99], productCategory: ['Electronics', 'Accessories'])

ARRAY RULES:
- Product-related fields MUST be arrays with 2-5 items representing realistic products for ${companyName}
- Parallel arrays must have the same length (e.g. if productName has 3 items, productSKU and productPrice must also have 3)
- Use industry-appropriate product names, SKU formats, and price points
- Other fields that naturally have multiple values may also be arrays (e.g. paymentMethods: ['card', 'paypal'], deliveryOptions: ['standard', 'express'])

Include fields for: revenue/financial data, customer behaviour, conversion metrics, risk/compliance, operational efficiency, product details (as arrays), engagement scores, and any industry-specific KPIs relevant to this journey.>>"
  }
}

Requirements:
- Create exactly 6 business-critical steps that generate measurable business events
- Step names MUST be domain-specific business actions (e.g. "EligibilityCheck", "QuoteGeneration", "PaymentAuthorization").
- NEVER use generic names like "Step1", "Step 2", "Stage1", "Phase2".
- Avoid reusing the same step names, service names, or scenario wording across different journeys unless the business flow is genuinely the same.
- Every step needs estimatedDuration (minutes) and businessRationale explaining revenue/experience impact
- Every substep needs duration (minutes) - substeps must add up to step duration
- Every JSON array item must be comma-separated. Never omit commas between substep objects.
- estimatedDuration and every substep duration must be JSON numbers, never strings.
- ServiceName = StepName + 'Service' in PascalCase format (for microservice architecture)
- ServiceName MUST also be domain-specific and must not be generic (forbidden: "Step1Service", "Step2Service").${journeyMode === 'agentic' ? '\n- **CRITICAL: This is an agentic journey — every step\'s "serviceName" MUST end with the literal suffix "_AgenticAI" (e.g. "PaymentAuthorizationService_AgenticAI"), so agentic services are distinguishable from manual Node.js services everywhere the name appears (journey JSON, business events, dashboards).**\n- **CRITICAL: This is an agentic journey — every step MUST include exactly 3 "aiPromptVariants" objects (decision-focused, risk-focused, efficiency-focused). Each variant\'s promptTemplate and genericResponseTemplate must be genuinely reworded for THIS step\'s specific task, not a copy-pasted template with only the step name swapped — the runtime picks one variant per execution so Dynatrace AI Observability shows meaningfully different prompts/responses instead of one repeated template.**' : ''}
- Use realistic durations that match industry performance expectations
- Only step 1 needs timestamp field
- Replace ALL placeholders with actual values based on ${companyName}'s business model
- **CRITICAL: Set industryType to specific industry (e.g. "Cloud Software", "Streaming Media", "E-commerce")**
- **CRITICAL: Set journeyType and journeyDetail to concise 2-3 word journey name (e.g. "Trial Signup", "Purchase Journey", "Support Request")**
- **CRITICAL: objectiveContract is mandatory and must be filled with vertical, horizontal, business objectives, criticalSteps matching real step names, failureModes, riskPolicy, observabilityRequirements, and chaosObjectiveInputs**
- **CRITICAL: each step may include a chaosDirective object so Nemesis can break a specific service intentionally; include faultType, targetService, impact, and optional targetField when appropriate**
- **CRITICAL: additionalFields must be 20-40 key-value pairs — no nested objects. Dynamically generate field names based on this company and journey. Product-related fields (names, SKUs, prices, categories) MUST be parallel arrays with 2-5 items. Other fields are flat scalars. Each field must have a real value, not a placeholder.**
- **CRITICAL: if the journey includes a business fault, express it as flat metadata in additionalFields and keep it business-event friendly: semanticFaultType, semanticFaultField, semanticFaultValue, semanticFaultStepName, semanticFaultBusinessImpact, semanticFaultExceptionClass, semanticFaultExceptionMessage, semanticFaultExceptionCategory, semanticFaultEmitException. Preserve explicit zero-values such as orderTotal = 0, transactionValue = 0, or taxAmount = 0.**
- **CRITICAL: for zero_order_total, stale_price, invalid_discount, inventory_mismatch, and approval_mismatch, include step-specific values that would make a Node.js journey service raise a business-rule exception and surface the fault in traces and business events.**
- **Field type rules: Revenue fields = numeric (e.g. 67.49), Metric fields = numeric (e.g. 0.72), String fields = text (e.g. "premium"), Product fields = identifiers (e.g. "SKU-001")**
- Focus on user actions that create business value and generate observable events
- Include realistic business metrics: conversion rates, transaction values, performance thresholds
- All business values should be realistic for their industry and market position
- All percentage values should be numeric (e.g. 0.72 not "72%")
- Durations must be numeric integers, not strings
- objectiveContract.criticalSteps must reference actual generated stepName values, not invented labels
- objectiveContract.allowedScenarios must fit the journey's business scenario and risk posture
- Focus on scenarios that would appear in business observability dashboards

Valid substeps example:
"substeps": [
  {"substepName": "CollectApplicantDetails", "duration": 4},
  {"substepName": "DisplayUpsellOptions", "duration": 3}
]

Return the response in JSON code format that can be copied from this UI

${mode.extra}

⚠️ BUSINESS EVENT TRACKING REQUIRED: Each step must produce measurable business outcomes ⚠️

⚠️ RESPONSE FORMAT: Return ONLY raw JSON — no markdown code fences, no \`\`\`json blocks, no explanation text before or after. The response must start with { and end with }. It will be parsed directly by JSON.parse().`;
};

export const PROMPT_DESCRIPTIONS = {
  csuite: {
    title: 'C-suite Analysis',
    description: 'Analyzes the company from a business observability perspective, identifying key revenue streams, critical journeys, and monitoring priorities.',
    icon: '👔',
  },
  journey: {
    title: 'Customer Journey',
    description: 'Generates a detailed customer journey JSON with business events, metrics, and observability data for simulation and testing.',
    icon: '🗺️',
  },
};
