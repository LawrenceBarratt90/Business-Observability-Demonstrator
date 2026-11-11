import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DQL_SYNTAX_RULES = `
DQL CRITICAL SYNTAX RULES (you MUST follow these):
- WRONG: filter field in ["a", "b"]  →  RIGHT: filter in(field, "a", "b")  (no array literals in DQL)
- WRONG: by: severity, status  →  RIGHT: by: {severity, status}  (multiple group fields need braces)
- contains() is already case-insensitive — never wrap in toLower()
- WRONG: matchesValue(stringField, "x")  →  RIGHT: contains(stringField, "x")  (matchesValue is for array fields like dt.tags ONLY)
- WRONG: substring(field, 0, 200)  →  RIGHT: substring(field, from: 0, to: 200)  (use named params)
- Variable refs in queries: $Var (single), array($Var) (multi-select), $Var:noquote (numbers)
- Entity fields: use dt.entity.host, dt.entity.service (NOT entity.id)
- entityName(dt.entity.service) to resolve ID→name
- No time-range filters in tile queries — the dashboard UI time picker handles this automatically
- Variable queries MUST return exactly 1 field (e.g., | fields entity.name)
`.trim();

export const FIELD_CATALOG = JSON.parse(
  readFileSync(path.join(__dirname, '../data/field-catalog.json'), 'utf-8')
);

export const FOCUS_CATEGORY_MAP = {
  revenue: ['revenue', 'customer', 'conversion', 'product'],
  executive: ['revenue', 'customer', 'satisfaction', 'conversion'],
  operations: ['operations', 'risk', 'risk_label', 'channel'],
  customer: ['customer', 'satisfaction', 'segment', 'conversion'],
  performance: ['operations', 'conversion', 'channel'],
  risk: ['risk', 'risk_label', 'operations'],
  marketing: ['channel', 'segment', 'market', 'product', 'conversion'],
  product: ['product', 'revenue', 'conversion', 'segment'],
};

export const BIZOBS_FIELD_KNOWLEDGE = `
BUSINESS EVENT DATA MODEL (available in Grail via "fetch bizevents"):

TOP-LEVEL FIELDS (json.*):
  json.companyName    — Company/tenant (e.g. "Telecommunications", "Financial Services")
  json.journeyType    — Journey type (e.g. "Purchase", "Broadband Signup", "Account Opening")
  json.stepName       — Journey step name (e.g. "Browse Plans", "Enter Details", "Payment")
  json.serviceName    — Linked Dynatrace service name (lowercase)
  json.hasError       — Boolean error flag
  event.kind          — Always "BIZ_EVENT" for business events
  event.type          — Step name
  event.category      — "Business Observability Demonstrator"

ADDITIONAL FIELDS (additionalfields.* — flattened from JSON payload):
  additionalfields.hasError         — Boolean: step had error
  additionalfields.processingTime   — Numeric: processing time in ms
  additionalfields.orderTotal       — Numeric: revenue/order value
  additionalfields.errorMessage     — String: error message text
  additionalfields.deviceType       — String: "Desktop", "Mobile", "Tablet"
  additionalfields.browser          — String: browser name
  additionalfields.region           — String: geographic region
  additionalfields.channel          — String: acquisition channel
  additionalfields.loyaltyTier      — String: customer loyalty tier
  additionalfields.churnRisk        — String: churn risk label ("high", "medium", "low") — use countBy, NOT avg
  additionalfields.abandonmentRisk  — String: abandonment risk label ("high", "medium", "low") — use countBy
  additionalfields.fraudRisk        — String: fraud risk label ("high", "medium", "low") — use countBy
  additionalfields.riskLevel        — String: risk level label — use countBy
  additionalfields.npsScore         — Numeric: NPS score
  additionalfields.netPromoterScore — Numeric: net promoter score (alias of npsScore)
  additionalfields.satisfactionScore — Numeric: satisfaction score
  additionalfields.satisfactionRating — Numeric: satisfaction rating (alias)
  additionalfields.customerLifetimeValue — Numeric: customer lifetime value
  additionalfields.conversionProbability — Numeric: conversion probability (0-1)
  additionalfields.conversionRate   — Numeric: conversion rate percentage
  additionalfields.engagementScore  — Numeric: engagement score
  additionalfields.retentionProbability — Numeric: retention probability
  additionalfields.planName         — String: selected plan/product name
  additionalfields.planPrice        — Numeric: plan price
  additionalfields.Productname      — String: product name
  additionalfields.ProductId        — String: product ID
  additionalfields.ProductType      — String: product type
  additionalfields.subscriptionType — String: subscription type
  additionalfields.paymentMethod    — String: payment method
  additionalfields.segment          — String: customer segment
  additionalfields.customerSegmentValue — String: customer segment value
  additionalfields.marketSegment    — String: market segment
  additionalfields.loyaltyStatus    — String: loyalty status label
  additionalfields.membershipStatus — String: membership status
  additionalfields.pricingTier      — String: pricing tier
  additionalfields.subscriptionLevel — String: subscription level
  additionalfields.transactionValue — Numeric: transaction monetary value
  additionalfields.Price            — Numeric: item price
  additionalfields.averageOrderValue — Numeric: average order value
  additionalfields.revenuePerCustomer — Numeric: revenue per customer
  additionalfields.profitMargin     — Numeric: profit margin percentage
  additionalfields.annualRevenue    — Numeric: annual revenue
  additionalfields.contractValue    — Numeric: contract monetary value
  additionalfields.operationalCost  — Numeric: operational cost
  additionalfields.acquisitionCost  — Numeric: customer acquisition cost
  additionalfields.sessionDuration  — Numeric: session duration ms
  additionalfields.pageViews        — Numeric: page view count
  additionalfields.purchaseFrequency — Numeric: purchase frequency
  additionalfields.location         — String: user location
  additionalfields.entryChannel     — String: entry channel
  additionalfields.customerIntent   — String: customer intent label

GOLDEN SIGNAL METRICS (Dynatrace service-level, via "timeseries"):
  dt.service.request.count          — Request count per service
  dt.service.request.response_time  — Response time per service
  dt.service.request.failure_count  — Failed request count per service

DASHBOARD VARIABLES (always available in queries as $Variable):
  $CompanyName  — Single-select: filters json.companyName
  $JourneyType  — Multi-select: filters json.journeyType (use: in(json.journeyType, $JourneyType))
  $Step         — Multi-select: filters json.stepName
  $Service      — Multi-select: filters linked Dynatrace services

KEY QUERY PATTERNS:
  Revenue:        summarize revenue = sum(additionalfields.orderTotal)
  Success Rate:   summarize total = count(), successful = countIf(isNull(additionalfields.hasError) or additionalfields.hasError == false) | fieldsAdd rate = round((toDouble(successful)/toDouble(total))*100, decimals:2)
  Error Rate:     summarize errors = countIf(additionalfields.hasError == true), total = count() | fieldsAdd rate = round((toDouble(errors)/toDouble(total))*100, decimals:2)
  P90 Latency:    summarize p90 = percentile(additionalfields.processingTime, 90)
  Time Series:    makeTimeseries success = countIf(isNull(additionalfields.hasError) or additionalfields.hasError == false), failed = countIf(additionalfields.hasError == true), bins:30
  SLA Compliance: summarize total = count(), withinSLA = countIf(additionalfields.processingTime < 5000), by: {json.stepName} | fieldsAdd compliance = (withinSLA / total) * 100
  Hourly Pattern: fieldsAdd hour = toString(getHour(timestamp)) | summarize Events = count(), by: {hour}
  Heatmap:        fieldsAdd hour = formatTimestamp(timestamp, format: "HH") | summarize count = count(), by: {json.stepName, hour}
  String Dim:     filter isNotNull(additionalfields.churnRisk) | summarize Count = count(), by: {additionalfields.churnRisk} | sort Count desc
  Numeric KPI:    summarize value = sum(additionalfields.orderTotal) (use singleValue visualization)
  Numeric byStep: summarize Value = avg(additionalfields.processingTime), by: {json.stepName} | sort Value desc

IMPORTANT TYPE RULES:
  - STRING fields (churnRisk, abandonmentRisk, fraudRisk, riskLevel, deviceType, loyaltyTier, segment, etc.)
    → NEVER use avg(), sum(), percentile() — these return NULL for strings
    → USE: summarize Count = count(), by: {additionalfields.fieldName}
    → Visualize with: donutChart, pieChart, categoricalBarChart
  - NUMERIC fields (orderTotal, processingTime, netPromoterScore, conversionProbability, etc.)
    → USE: sum(), avg(), percentile(), min(), max()
    → Visualize with: singleValue, categoricalBarChart, areaChart, table

VISUALIZATION BEST PRACTICES:
  singleValue  — Executive KPIs (one number: volume, rate, revenue)
  table        — Step metrics, SLA compliance, error details (multi-row aggregations)
  areaChart    — Volume over time, success vs failed trends (makeTimeseries)
  lineChart    — Error rate trends, golden signals (timeseries)
  donutChart   — Events by step proportional breakdown
  categoricalBarChart — Events by step (bar), volume distribution
  pieChart     — Hourly activity pattern
  heatmap      — Step × Hour activity matrix
`.trim();

export const DT_THRESHOLD_COLORS = {
  ideal: 'var(--dt-colors-charts-status-ideal-default, #2f6862)',
  warning: 'var(--dt-colors-charts-status-warning-default, #eea53c)',
  critical: 'var(--dt-colors-charts-status-critical-default, #c62239)',
};
