// The Business Events OpenPipeline parses rqBody and renames an event "<step> - Exception" when
// json.hasError is true, and dashboards count errors the same way. Pre-planned faults already
// set hasError in the request, but failures that happen at runtime (chaos, injected errors,
// handler errors) do not. Mark the event's request body for any step that actually failed.
export function stepFailed(responseBody, statusCode) {
  return responseBody?.status === 'error' || responseBody?.chaosOutcome === true || Number(statusCode) >= 400;
}

export function requestBodyForEvent(requestBody, responseBody, statusCode) {
  const base = requestBody && typeof requestBody === 'object' ? requestBody : {};
  return stepFailed(responseBody, statusCode) ? { ...base, hasError: true } : base;
}
