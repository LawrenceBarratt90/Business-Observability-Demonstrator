import json
import os
import time
from typing import Any, Dict, List, Optional

import httpx
from fastapi import FastAPI
from pydantic import BaseModel, Field
from opentelemetry import metrics, propagate, trace
from opentelemetry.trace import SpanKind, Status, StatusCode
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

from langgraph_agent_service import build_step_prompt, flush_dynatrace_tracing, llm, parse_step_payload, send_bizevent
from worker_context import current_worker_context

SERVICE_NAME = os.getenv('SERVICE_NAME', 'bizobs-langgraph-step')
JOURNEY_TYPE = os.getenv('JOURNEY_TYPE', 'unknown')
JOURNEY_NAME = os.getenv('JOURNEY_NAME', JOURNEY_TYPE)
STEP_NAME = os.getenv('STEP_NAME', 'unknown-step')
MODEL_NAME = os.getenv('OLLAMA_MODEL', 'llama3.2:1b')
AGENTIC_STEP_HANDOFF_TIMEOUT_SECONDS = float(os.getenv('AGENTIC_STEP_HANDOFF_TIMEOUT_SECONDS', '390'))

meter = metrics.get_meter('bizobs.agentic-child-service', '1.0.0')
token_counter = meter.create_counter('gen_ai.client.token.usage', unit='token')
request_counter = meter.create_counter('gen_ai.client.operation.count', unit='{request}')
duration_histogram = meter.create_histogram('gen_ai.client.operation.duration', unit='ms')


def estimate_tokens(value: Any) -> int:
    return max(1, (len(str(value or '')) + 3) // 4)


class StepRequest(BaseModel):
    journey: Dict[str, Any]
    step: Dict[str, Any]
    correlationId: Optional[str] = None
    traceMetadata: Dict[str, Any] = Field(default_factory=dict)
    customerProfile: Dict[str, Any] = Field(default_factory=dict)
    additionalFields: Dict[str, Any] = Field(default_factory=dict)
    # Journey chain context — lets this step call the NEXT step directly (service-to-service),
    # matching the manual/Node journeys' callService() pattern instead of the orchestrator
    # calling every step, so Smartscape shows a real A -> B -> C chain instead of a star.
    steps: List[Dict[str, Any]] = Field(default_factory=list)
    stepIndex: int = 0
    servicePortMap: Dict[str, Any] = Field(default_factory=dict)
    previousResults: Dict[str, Any] = Field(default_factory=dict)


def resolve_deterministic_fault(step: Dict[str, Any], additional_fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Business rules must not depend on the LLM choosing to fail — mirrors Node's
    deterministic hasError/chaosDirective handling in the manual journey path."""
    step_name = step.get('stepName')
    directive = step.get('chaosDirective')
    directive_enabled = isinstance(directive, dict) and directive.get('enabled') is True
    fault_targets_step = additional_fields.get('semanticFaultEmitException') is True and additional_fields.get('semanticFaultStepName') == step_name
    if not directive_enabled and not fault_targets_step:
        return None

    return {
        'status': 'error',
        'result': {
            'stepCompleted': False,
            'duration_actual_ms': 0,
            'metrics': {'processed': 1, 'succeeded': 0, 'failed': 1},
            'output': {'summary': additional_fields.get('semanticFaultExceptionMessage') or f"Business rule violation in {step_name}"},
        },
        'error': additional_fields.get('semanticFaultExceptionMessage') or f"Business rule violation in {step_name}",
        'faultType': additional_fields.get('semanticFaultType') or (directive or {}).get('faultType'),
        'exceptionClass': additional_fields.get('semanticFaultExceptionClass', 'BusinessRuleException'),
    }


app = FastAPI(title=f'BizObs Agentic Step Service: {SERVICE_NAME}')
FastAPIInstrumentor.instrument_app(app)


@app.on_event('shutdown')
def _on_shutdown() -> None:
    flush_dynatrace_tracing()


@app.get('/health')
def health() -> Dict[str, Any]:
    return {
        'status': 'ok',
        'serviceName': SERVICE_NAME,
        'executionEngine': 'agentic-child-langgraph',
        'journeyType': JOURNEY_TYPE,
        'journeyName': JOURNEY_NAME,
        'stepName': STEP_NAME,
    }


agent_tracer = trace.get_tracer('bizobs-ai-agents', '2.0.0')


@app.post('/process')
def execute_step(payload: StepRequest) -> Dict[str, Any]:
    journey = payload.journey or {}
    step = payload.step or {}
    pooled = current_worker_context.get()
    service_name = pooled['service_name'] if pooled else SERVICE_NAME
    journey_id = journey.get('journeyId') or payload.correlationId or 'agentic-journey'
    step_name = step.get('stepName') or STEP_NAME
    company_name = journey.get('companyName') or ''
    correlation_id = payload.correlationId or journey.get('correlationId') or journey_id

    # Agent span — same "{agent}.{operation}" convention as utils/otelTracing.ts withAgentSpan(),
    # so this agentic journey shows up in AI Observability alongside the existing Node agents
    # (ceo/finance/fixit/gremlin/librarian/operations/support) without changing any of them.
    request_tracer = pooled['tracer'] if pooled else agent_tracer
    with request_tracer.start_as_current_span(f'{step_name}.executeStep', kind=SpanKind.INTERNAL) as agent_span:
        agent_span.set_attributes({
            'ai.agent.name': step_name,
            'ai.agent.operation': 'executeStep',
            'gen_ai.agent.name': step_name,
            'gen_ai.agent.id': service_name,
            'gen_ai.agent.type': 'bizobs-agent',
            'gen_ai.system': 'bizobs',
            'gen_ai.operation.name': 'invoke_agent',
            'gen_ai.operation.kind': 'invoke_agent',
            'service.name': service_name,
            'journey.id': journey_id,
            'journey.correlationId': correlation_id,
            'journey.company': company_name,
            'journey.type': journey.get('journeyType') or JOURNEY_TYPE,
            'journey.name': journey.get('journeyName') or JOURNEY_NAME,
            'journey.step.name': step_name,
            'journey.execution.engine': 'agentic',
        })
        # Full business context on the agent span — Python has no OneAgent bizevent
        # auto-capture, so this is how the same context surfaces in Grail/traces.
        for key, value in payload.customerProfile.items():
            agent_span.set_attribute(f'business.customerProfile.{key}', str(value))
        for key, value in payload.additionalFields.items():
            agent_span.set_attribute(f'business.additionalFields.{key}', str(value))

        try:
            completion, parsed, duration_ms = _run_model_span(step, journey, payload)
        except Exception as error:
            agent_span.record_exception(error)
            agent_span.set_status(Status(StatusCode.ERROR, str(error)))
            raise

        deterministic_fault = resolve_deterministic_fault(step, payload.additionalFields)
        if deterministic_fault:
            parsed = deterministic_fault
            exception_name = str(deterministic_fault.get('exceptionClass') or 'BusinessRuleException')
            exception_type = type(exception_name if exception_name.isidentifier() else 'BusinessRuleException', (RuntimeError,), {})
            agent_span.record_exception(exception_type(deterministic_fault['error']))
            agent_span.set_attributes({
                'error.type': deterministic_fault['exceptionClass'],
                'business.fault.type': deterministic_fault.get('faultType') or 'unknown',
            })
            agent_span.set_status(Status(StatusCode.ERROR, deterministic_fault['error']))
        else:
            agent_span.set_status(Status(StatusCode.OK))

        model_duration = parsed.get('result', {}).get('duration_actual_ms', duration_ms)
        try:
            model_duration = int(model_duration)
        except (TypeError, ValueError):
            model_duration = duration_ms
        own_result = {
            'stepName': step_name,
            'serviceName': service_name,
            'status': parsed.get('status', 'success'),
            'duration': model_duration,
            'result': parsed.get('result', {}),
            'error': parsed.get('error'),
            'executionEngine': 'agentic',
            'decisionSource': 'deterministic_fault' if deterministic_fault else 'model',
            'executionId': correlation_id,
            # Echo the full business context back on every step, matching the manual/Node
            # journey path (dynamic-step-service.js) which returns additionalFields,
            # customerProfile, traceMetadata, businessRationale, substeps etc. on each step
            # response — agentic steps previously dropped all of this after using it for
            # the LLM call, so per-step results looked thin next to manual ones.
            'additionalFields': payload.additionalFields,
            'customerProfile': payload.customerProfile,
            'traceMetadata': payload.traceMetadata,
            'category': step.get('category', 'general'),
            'description': step.get('description', ''),
            'businessRationale': step.get('businessRationale', ''),
            'estimatedDuration': step.get('estimatedDuration'),
            'substeps': step.get('substeps', []),
            'bizEvent': {
                'stepName': step_name,
                'category': step.get('category', 'general'),
                'description': step.get('description', ''),
                'businessRationale': step.get('businessRationale', ''),
                'additionalFields': payload.additionalFields,
                **parsed.get('result', {}).get('output', {}),
            },
        }

        # Python has no OneAgent, so there's no automatic rqBody/rsBody capture like the
        # manual/Node "BizObs App" business event rule gets for free on every POST /process.
        # Reproduce the same shape manually: full request + full response, correlated to
        # this step's own span via a traceparent header, so agentic steps show up in Grail
        # alongside manual ones with the same rqBody/rsBody fields.
        bizevent_trace_headers: Dict[str, str] = {}
        propagate.inject(bizevent_trace_headers)
        send_bizevent('bizevents.agentic.step', {
            'companyName': company_name,
            'journeyType': journey.get('journeyType') or JOURNEY_TYPE,
            'journeyName': journey.get('journeyName') or JOURNEY_NAME,
            'journeyId': journey_id,
            'correlationId': correlation_id,
            'stepName': step_name,
            'serviceName': service_name,
            'journeyStatus': parsed.get('status', 'success'),
            'executionEngine': 'agentic',
            'genAiSystem': 'ollama',
            'genAiModel': MODEL_NAME,
            'additionalFields': payload.additionalFields,
            # The OpenPipeline marks an event as an exception from json.hasError in rqBody; a runtime failure
            # (model rejection, chaos) is not in the original request, so set it here.
            'rqBody': json.dumps({**payload.model_dump(), **({'hasError': True} if (own_result or {}).get('status') == 'error' or parsed.get('status') == 'error' else {})}, default=str),
            'rsBody': json.dumps(own_result, default=str),
        }, trace_headers=bizevent_trace_headers)

        # Call the NEXT step directly from this process (mirrors Node's callService() chaining
        # in dynamic-step-service.js) so Dynatrace sees a real A -> B -> C service chain instead
        # of every step being a sibling call from the main app.
        next_index = payload.stepIndex + 1
        if next_index < len(payload.steps):
            next_step = payload.steps[next_index]
            next_service_name = next_step.get('serviceName') or next_step.get('stepName')
            next_port = (
                payload.servicePortMap.get(next_step.get('serviceName'))
                or payload.servicePortMap.get(next_step.get('stepName'))
            )
            if next_port:
                next_headers: Dict[str, str] = {'x-correlation-id': correlation_id}
                propagate.inject(next_headers)  # injects traceparent from the active agent_span
                next_body = {
                    'journey': journey,
                    'step': next_step,
                    'correlationId': correlation_id,
                    'traceMetadata': payload.traceMetadata,
                    'customerProfile': payload.customerProfile,
                    'additionalFields': payload.additionalFields,
                    'steps': payload.steps,
                    'stepIndex': next_index,
                    'servicePortMap': payload.servicePortMap,
                    'previousResults': {**payload.previousResults, step_name: own_result},
                }
                try:
                    with httpx.Client(timeout=AGENTIC_STEP_HANDOFF_TIMEOUT_SECONDS) as client:
                        next_response = client.post(
                            # Same path as manual/Node services ('/process') so OneAgent's
                            # existing HTTP business-event capture rule (path STARTS_WITH
                            # "/process") captures agentic traffic directly from the trace,
                            # the same way it does for manual journeys.
                            f'http://127.0.0.1:{next_port}/process',
                            json=next_body,
                            headers=next_headers,
                        )
                        next_response.raise_for_status()
                        own_result['next'] = next_response.json()
                except Exception as error:
                    agent_span.record_exception(error)
                    own_result['nextError'] = f'Failed to call next step {next_service_name}: {error}'
                    print(f'[{SERVICE_NAME}] Error calling next step {next_service_name}: {error}')

        return own_result


def _run_model_span(step: Dict[str, Any], journey: Dict[str, Any], payload: 'StepRequest'):
    """Model-call span — same 'chat {model}' convention as ai-generate.js / withGenAISpan(),
    with prompt/completion captured as both attributes and span events so Dynatrace shows the
    full prompt/response content, matching the existing GitHub Models integration."""
    prompt = build_step_prompt(step, journey, payload.customerProfile, payload.additionalFields, payload.previousResults)
    span_name = f'chat {MODEL_NAME}'

    pooled = current_worker_context.get()
    request_tracer = pooled['tracer'] if pooled else trace.get_tracer('bizobs-ai-agents', '2.0.0')
    with request_tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as model_span:
        model_span.set_attributes({
            'gen_ai.system': 'ollama',
            'gen_ai.provider.name': 'ollama',
            'gen_ai.operation.name': 'chat',
            'gen_ai.operation.kind': 'chat',
            'gen_ai.request.model': MODEL_NAME,
            'gen_ai.prompt.0.role': 'user',
            'gen_ai.prompt.0.content': prompt[:4096],
        })
        model_span.add_event('gen_ai.content.prompt', {
            'gen_ai.prompt': json.dumps([{'role': 'user', 'content': prompt[:8192]}]),
        })

        started_at = time.monotonic()
        for attempt in range(4):
            try:
                model_result = llm.invoke(prompt)
                break
            except Exception as error:
                timed_out = isinstance(error, httpx.TimeoutException)
                model_busy = getattr(error, 'status_code', None) == 503 and (
                    'busy' in str(error).lower() or 'pending requests' in str(error).lower())
                if not (timed_out or model_busy) or attempt == 3:
                    model_span.record_exception(error)
                    model_span.set_status(Status(StatusCode.ERROR, str(error)))
                    raise
                model_span.add_event('gen_ai.request.retry', {
                    'retry.attempt': attempt + 2,
                    'exception.type': type(error).__name__,
                })
                time.sleep(2 ** attempt)

        try:
            completion = str(getattr(model_result, 'content', model_result))
            parsed = parse_step_payload(completion, step)
        except Exception as error:
            model_span.record_exception(error)
            model_span.set_status(Status(StatusCode.ERROR, str(error)))
            raise

        duration_ms = int((time.monotonic() - started_at) * 1000)
        input_tokens = estimate_tokens(prompt)
        output_tokens = estimate_tokens(completion)
        gen_ai_attributes = {
            'gen_ai.system': 'ollama',
            'gen_ai.provider.name': 'ollama',
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': MODEL_NAME,
        }

        model_span.set_attributes({
            'gen_ai.response.model': MODEL_NAME,
            'gen_ai.completion.0.role': 'assistant',
            'gen_ai.completion.0.content': completion[:4096],
            'gen_ai.usage.input_tokens': input_tokens,
            'gen_ai.usage.output_tokens': output_tokens,
            'gen_ai.usage.prompt_tokens': input_tokens,
            'gen_ai.usage.completion_tokens': output_tokens,
            'gen_ai.response.duration_ms': duration_ms,
        })
        model_span.add_event('gen_ai.content.completion', {
            'gen_ai.completion': json.dumps([{'role': 'assistant', 'content': completion[:8192]}]),
        })
        model_span.set_status(Status(StatusCode.OK))

        token_counter.add(input_tokens, {**gen_ai_attributes, 'gen_ai.token.type': 'input'})
        token_counter.add(output_tokens, {**gen_ai_attributes, 'gen_ai.token.type': 'output'})
        duration_histogram.record(duration_ms, gen_ai_attributes)
        request_counter.add(1, {**gen_ai_attributes, 'gen_ai.response.status': 'ok'})

        return completion, parsed, duration_ms
