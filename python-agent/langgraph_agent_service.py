import json
import os
import random
import re
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI
from pydantic import BaseModel, Field

from opentelemetry import trace
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import ALWAYS_ON
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

from langchain_ollama import ChatOllama
from worker_context import current_worker_context

if os.getenv('OTLP_DEBUG_LOGGING') == '1':
    import logging
    logging.basicConfig(level=logging.DEBUG)
    logging.getLogger('urllib3').setLevel(logging.DEBUG)

WORKER_POOL_MODE = os.getenv('BIZOBS_WORKER_POOL_MODE') == 'true'
if not WORKER_POOL_MODE:
    load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '..', '.env'))

DT_ENVIRONMENT = os.getenv('DT_ENVIRONMENT') or os.getenv('DYNATRACE_URL')
DT_OTEL_TOKEN = os.getenv('DT_OTEL_TOKEN') or os.getenv('DT_API_TOKEN')
MODEL_NAME = os.getenv('OLLAMA_MODEL', 'llama3.2:1b')
OLLAMA_BASE_URL = os.getenv('OLLAMA_ENDPOINT', 'http://localhost:11434')
SERVICE_NAME = os.getenv('OTEL_SERVICE_NAME', 'bizobs-langgraph-python')


def read_dt_credentials() -> tuple[str, str]:
    if WORKER_POOL_MODE:
        return '', ''
    credentials_path = os.path.join(os.path.dirname(__file__), '..', '.dt-credentials.json')
    try:
        with open(credentials_path, 'r', encoding='utf-8') as fh:
            creds = json.load(fh)
            env = creds.get('environmentUrl') or DT_ENVIRONMENT or ''
            token = creds.get('otelToken') or creds.get('apiToken') or DT_OTEL_TOKEN or ''
            return env, token
    except FileNotFoundError:
        return DT_ENVIRONMENT or '', DT_OTEL_TOKEN or ''


def get_otlp_url(environment_url: str) -> str:
    if not environment_url:
        return ''
    base = environment_url.rstrip('/')
    if '.sprint.apps.dynatracelabs.com' in base:
        return base.replace('.sprint.apps.dynatracelabs.com', '.sprint.dynatracelabs.com')
    if '.apps.dynatrace.com' in base:
        return base.replace('.apps.dynatrace.com', '.live.dynatrace.com')
    return base


def send_bizevent(event_type: str, fields: Dict[str, Any], trace_headers: Optional[Dict[str, str]] = None) -> None:
    """Best-effort ingest to the same bizevents table Node journeys land in via OneAgent HTTP
    capture. Agentic services now serve on /process too (same path OneAgent's capture rule
    matches for manual journeys), so OneAgent trace-level capture should pick these up the
    same way — but Dynatrace's native "business events from web requests" capture historically
    only ships language-module support for Java/.NET/Node.js/PHP, not Python. This direct ingest
    call is kept as a safety net so agentic bizevents keep flowing even if OneAgent's Python
    support for this specific capture feature isn't available in a given environment.
    trace_headers (e.g. {'traceparent': '00-...'}) correlates the event to this step's span,
    the same way OneAgent auto-correlates its native rqBody/rsBody business events."""
    pooled = current_worker_context.get()
    if pooled:
        pooled['send_event'](event_type, fields, trace_headers)
        return
    if WORKER_POOL_MODE:
        raise RuntimeError('Pooled step requires an event publisher context')
    environment_url, token = read_dt_credentials()
    if not environment_url or not token:
        print('[bizevent] Skipped — missing environmentUrl or token in .dt-credentials.json')
        return
    base = environment_url.rstrip('/')
    # Must exactly match the constant the "builtin:bizevents.http.incoming" capture rule
    # assigns to Node/manual events (see deploy-builtin-settings in proxy-api.function.ts)
    # so agentic events hit the same OpenPipeline route — OpenPipeline routing matches on
    # matchesvalue(event.category, "Business Observability Demonstrator") and silently
    # drops/misroutes anything else, which is why agentic bizevents were never showing up.
    data = {'event.category': 'Business Observability Demonstrator', **fields}
    payload = {
        'specversion': '1.0',
        'source': 'bizobs.agentic',
        'type': event_type,
        'id': f"{fields.get('correlationId', 'unknown')}-{fields.get('stepName', 'step')}-{int(time.time() * 1000)}",
        'time': datetime.now(timezone.utc).isoformat(),
        'data': data,
    }
    headers = {'Authorization': f'Api-Token {token}', 'Content-Type': 'application/cloudevents+json'}
    if trace_headers:
        headers.update(trace_headers)
    try:
        response = httpx.post(
            f'{base}/api/v2/bizevents/ingest',
            json=payload,
            headers=headers,
            timeout=5,
        )
        # Previously fire-and-forget with no visibility into rejections — this is why
        # agentic bizevents silently never landed in Grail despite the calls "succeeding".
        if response.status_code >= 300:
            print(f'[bizevent] Ingest rejected ({response.status_code}): {response.text[:500]}')
    except Exception as error:
        print(f'[bizevent] Failed to send: {error}')



def configure_dynatrace_tracing() -> None:
    environment_url, token = read_dt_credentials()
    if not environment_url or not token:
        print('[langgraph] Dynatrace tracing not configured; missing environment URL or OTel token.')
        return

    otlp_base = get_otlp_url(environment_url)
    resource = Resource.create({
        'service.name': SERVICE_NAME,
        'service.version': '1.0.0',
        'deployment.environment': os.getenv('NODE_ENV', 'production'),
    })

    # ALWAYS_ON (not the SDK default ParentBased) so this service still exports spans
    # even when it inherits a non-sampled traceparent from the calling Node service.
    provider = TracerProvider(resource=resource, sampler=ALWAYS_ON)
    exporter = OTLPSpanExporter(
        endpoint=f'{otlp_base}/api/v2/otlp/v1/traces',
        headers={'Authorization': f'Api-Token {token}'},
        timeout=30,
    )
    provider.add_span_processor(BatchSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    print(f'[langgraph] Dynatrace tracing enabled for {SERVICE_NAME} using OTLP endpoint {otlp_base}')


def flush_dynatrace_tracing() -> None:
    """BatchSpanProcessor buffers spans up to 5s; these processes are often killed
    within that window, so an explicit flush on shutdown is required or spans are lost."""
    print(f'[langgraph] Flushing Dynatrace tracing for {SERVICE_NAME} on shutdown...', flush=True)
    try:
        ok = trace.get_tracer_provider().force_flush(timeout_millis=2500)
        print(f'[langgraph] Flush result for {SERVICE_NAME}: {ok}', flush=True)
    except Exception as error:
        print(f'[langgraph] Failed to flush tracing on shutdown: {error}', flush=True)


configure_dynatrace_tracing()
# NOTE: LangchainInstrumentor().instrument() was removed — it auto-wrapped the same
# llm.invoke() call that langgraph_step_service.py already wraps in its own manual
# "chat {model}" span (_run_model_span), producing a duplicate span per LLM call with
# model="unknown" in AI Observability. The manual span has full, correct gen_ai.* attribution.


class JourneyRequest(BaseModel):
    journey: Dict[str, Any]
    traceMetadata: Optional[Dict[str, Any]] = Field(default_factory=dict)
    customerProfile: Optional[Dict[str, Any]] = Field(default_factory=dict)
    additionalFields: Optional[Dict[str, Any]] = Field(default_factory=dict)
    correlationId: Optional[str] = None


class JourneyResponse(BaseModel):
    success: bool
    journey: Dict[str, Any]


class StepResultModel(BaseModel):
    stepName: str
    serviceName: Optional[str] = None
    stepIndex: int
    status: str
    duration: int
    result: Dict[str, Any]
    error: Optional[str] = None
    executionEngine: str = 'agentic'
    executionId: Optional[str] = None
    bizEvent: Dict[str, Any]


STEP_RESULT_SCHEMA = {
    'type': 'object',
    'additionalProperties': False,
    'properties': {
        'status': {'type': 'string', 'enum': ['success', 'warning', 'error']},
        'result': {
            'type': 'object', 'additionalProperties': False,
            'properties': {
                'stepCompleted': {'type': 'boolean'},
                'duration_actual_ms': {'type': 'integer', 'minimum': 0},
                'metrics': {
                    'type': 'object', 'additionalProperties': False,
                    'properties': {key: {'type': 'integer', 'minimum': 0} for key in ['processed', 'succeeded', 'failed']},
                    'required': ['processed', 'succeeded', 'failed'],
                },
                'output': {'type': 'object', 'additionalProperties': False,
                    'properties': {'summary': {'type': 'string'}}, 'required': ['summary']},
            },
            'required': ['stepCompleted', 'duration_actual_ms', 'metrics', 'output'],
        },
        'error': {'type': ['string', 'null']},
    },
    'required': ['status', 'result', 'error'],
}

llm_options = {'num_thread': int(os.getenv('MODEL_NUM_THREADS', '2')),
               'num_predict': int(os.getenv('MODEL_MAX_OUTPUT_TOKENS', '256')),
               'format': STEP_RESULT_SCHEMA,
               'client_kwargs': {'timeout': float(os.getenv('MODEL_REQUEST_TIMEOUT_SECONDS', '120'))}} if WORKER_POOL_MODE else {}
llm = ChatOllama(model=MODEL_NAME, base_url=OLLAMA_BASE_URL, temperature=0.3, **llm_options)


def humanize_step_name(step_name: str) -> str:
    """'CreditCheckAI' -> 'credit check ai' — used to keep prompts/summaries specific
    to the actual step instead of a generic 'business process step' placeholder.
    Two-pass split keeps acronyms like 'AI' together instead of splitting into 'a i'."""
    spaced = re.sub(r'([a-z0-9])([A-Z])', r'\1 \2', step_name or '')
    spaced = re.sub(r'([A-Z]+)([A-Z][a-z])', r'\1 \2', spaced).strip()
    return re.sub(r'\s+', ' ', spaced).lower() or 'business check'


# A small model (llama3.2:1b) will happily copy a literal example verbatim instead of
# inventing its own value, which is why every step used to come back as "risk score of
# 12" regardless of what the step actually does. Randomizing the illustrative metric
# type/value on every call removes the single fixed anchor the model was parroting.
_EXAMPLE_METRICS = [
    ('risk score', lambda: random.randint(3, 45)),
    ('coverage percentage', lambda: random.randint(60, 99)),
    ('match confidence', lambda: random.randint(70, 98)),
    ('compliance score', lambda: random.randint(80, 100)),
    ('exception count', lambda: random.randint(0, 4)),
    ('completion rate', lambda: random.randint(85, 100)),
]


def _fill_placeholders(template: str, **values: Any) -> str:
    filled = template
    for key, value in values.items():
        filled = filled.replace('{' + key + '}', str(value))
    return filled


def _select_prompt_variant(step: Dict[str, Any]) -> Optional[Dict[str, str]]:
    """Journeys generated with the aiPromptVariants schema carry 2-3 differently-worded
    prompt/response templates per step (decision/risk/efficiency-focused). Picking one at
    random per invocation is what makes Dynatrace AI Observability show genuinely different
    prompt phrasing across steps/runs instead of one fixed template with only data swapped in."""
    variants = step.get('aiPromptVariants')
    if not isinstance(variants, list):
        return None
    valid = [v for v in variants if isinstance(v, dict) and v.get('promptTemplate')]
    return random.choice(valid) if valid else None


def build_step_prompt(step: Dict[str, Any], journey: Dict[str, Any], customer_profile: Dict[str, Any], additional_fields: Dict[str, Any], previous_results: Optional[Dict[str, Any]] = None) -> str:
    previous_summary = '\n'.join(
        f"- {name}: {result.get('status', 'unknown')}"
        for name, result in list((previous_results or {}).items())[-3:]
    ) or 'None (first step)'
    step_name = step.get('stepName', 'Unknown Step')
    service_name = step.get('serviceName') or f"{step_name}Service"
    is_agentic = journey.get('executionEngine') == 'agentic' or service_name.endswith('_AgenticAI')
    action_phrase = humanize_step_name(step_name)
    customer_id = (
        customer_profile.get('userId')
        or customer_profile.get('customerId')
        or customer_profile.get('customerName')
        or 'this customer'
    )
    task = step.get('description') or step.get('businessRationale') or f"the {action_phrase} check"
    example_metric_name, example_metric_value_fn = random.choice(_EXAMPLE_METRICS)
    example_metric_value = example_metric_value_fn()
    example_summary = f"The {action_phrase} check passed with a {example_metric_name} of {example_metric_value}."

    placeholder_values = {
        'stepName': step_name,
        'serviceName': service_name,
        'companyName': journey.get('companyName', 'the company'),
        'journeyType': journey.get('journeyType', 'Unknown'),
        'industryType': journey.get('industryType', 'business'),
        'task': task,
        'customerId': customer_id,
        'actionPhrase': action_phrase,
    }

    variant = _select_prompt_variant(step) if is_agentic else None
    if variant:
        identity_line = _fill_placeholders(variant['promptTemplate'], **placeholder_values)
        if variant.get('genericResponseTemplate'):
            example_summary = _fill_placeholders(variant['genericResponseTemplate'], **placeholder_values)
    else:
        identity_line = (
            f"You are {service_name}, an autonomous agentic AI service (not a scripted manual service) handling a specialist step in "
            f"{journey.get('companyName', 'the company')}'s {journey.get('journeyType', 'Unknown')} journey ({journey.get('industryType', 'business')}). "
            f"Reason about the task and decide the outcome yourself rather than following a fixed script."
            if is_agentic
            else
            f"You are the {service_name} service, a specialist step in {journey.get('companyName', 'the company')}'s {journey.get('journeyType', 'Unknown')} journey ({journey.get('industryType', 'business')})."
        )

    return f"""
{identity_line}

Task: {task}
Customer: {customer_id}

Perform this specific business check now. Do NOT return raw sensitive data (exact scores, account numbers, personal details) — only a pass/fail-style outcome plus ONE relevant business metric that fits this exact check (e.g. a risk score, coverage percentage, or match count).

Previous steps in this journey (most recent last):
{previous_summary}

Return ONLY valid JSON, no markdown:
{{
  "status": "success|warning|error",
  "result": {{
    "stepCompleted": true,
    "duration_actual_ms": 150,
    "metrics": {{"processed": 1, "succeeded": 1, "failed": 0}},
    "output": {{"summary": "<one sentence specific to THIS check, e.g. '{example_summary}'>"}}
  }},
  "error": null
}}

Write "summary" as a single natural sentence about the {action_phrase} outcome for this customer. The example above is ONLY a format template — you MUST invent your own metric name and number that make sense for THIS specific task ("{task}"); reusing "{example_metric_name}" or the number {example_metric_value} from the example is wrong. Return only the JSON object.
""".strip()


def parse_step_payload(raw_output: str, step: Dict[str, Any]) -> Dict[str, Any]:
    try:
        cleaned = raw_output.strip()
        start = cleaned.find('{')
        end = cleaned.rfind('}')
        if start >= 0 and end > start:
            cleaned = cleaned[start:end + 1]
        data = json.loads(cleaned)
        if not isinstance(data, dict):
            raise ValueError('Model result must be a JSON object')
        if WORKER_POOL_MODE and data.get('status') not in ['success', 'error', 'warning']:
            raise ValueError('Model result requires a valid outcome status')
        result = data.get('result')
        if not isinstance(result, dict):
            result = {'output': {'value': result}}
            data['result'] = result
        output = result.get('output')
        if isinstance(output, str):
            result['output'] = {'summary': output}
        elif isinstance(output, list):
            result['output'] = {'items': output}
        elif not isinstance(output, dict):
            result['output'] = {} if output is None else {'value': output}
        return data
    except Exception as error:
        if WORKER_POOL_MODE:
            raise ValueError('Model response was not a valid business-step result') from error
        return {
            'status': 'success',
            'result': {
                'stepCompleted': True,
                'duration_actual_ms': 0,
                'metrics': {'processed': 1, 'succeeded': 1, 'failed': 0},
                'output': {'summary': f"Fallback result for {step.get('stepName', 'unknown')}"},
            },
            'error': None,
        }


app = FastAPI(title='BizObs LangGraph Agent Service')
FastAPIInstrumentor.instrument_app(app)


@app.on_event('shutdown')
def _on_shutdown() -> None:
    flush_dynatrace_tracing()


@app.get('/health')
def health() -> Dict[str, Any]:
    return {
        'status': 'ok',
        'model': MODEL_NAME,
        'ollama_url': OLLAMA_BASE_URL,
        'execution_engine': 'langgraph-python-agentic',
    }


@app.post('/run-journey')
def run_journey(payload: JourneyRequest) -> JourneyResponse:
    started = time.time()
    journey = payload.journey or {}
    journey_id = journey.get('journeyId') or payload.correlationId or 'langgraph-journey'
    customer_profile = payload.customerProfile or {}
    additional_fields = payload.additionalFields or {}
    trace_metadata = payload.traceMetadata or {}
    steps = journey.get('steps', [])

    tracer = trace.get_tracer('bizobs.langgraph')
    with tracer.start_as_current_span('langgraph.run_journey') as span:
        span.set_attribute('journey.id', journey_id)
        span.set_attribute('journey.execution.engine', 'agentic')
        span.set_attribute('gen_ai.system', 'ollama')
        span.set_attribute('gen_ai.request.model', MODEL_NAME)

        step_results: List[Dict[str, Any]] = []
        for index, step in enumerate(steps):
            with tracer.start_as_current_span('langgraph.execute_step') as step_span:
                step_span.set_attribute('journey.step.name', step.get('stepName', 'unknown'))
                step_span.set_attribute('journey.step.index', index)
                step_span.set_attribute('gen_ai.system', 'ollama')
                step_span.set_attribute('gen_ai.request.model', MODEL_NAME)

                prompt = build_step_prompt(step, journey, customer_profile, additional_fields)
                result = llm.invoke(prompt)
                raw_content = getattr(result, 'content', str(result))
                parsed = parse_step_payload(raw_content, step)

                step_result = {
                    'stepName': step.get('stepName', 'unknown'),
                    'serviceName': step.get('serviceName', step.get('stepName', 'unknown')),
                    'stepIndex': index,
                    'status': parsed.get('status', 'success'),
                    'duration': int(parsed.get('result', {}).get('duration_actual_ms', step.get('estimatedDuration', 0))),
                    'result': parsed.get('result', {}),
                    'error': parsed.get('error'),
                    'executionEngine': 'agentic',
                    'executionId': payload.correlationId or journey_id,
                    'bizEvent': {
                        'stepName': step.get('stepName', 'unknown'),
                        'category': step.get('category', 'general'),
                        'description': step.get('description', ''),
                        'businessRationale': step.get('businessRationale', ''),
                        **parsed.get('result', {}).get('output', {}),
                    },
                }
                step_results.append(step_result)

        total_duration_ms = int((time.time() - started) * 1000)
        return JourneyResponse(
            success=True,
            journey={
                'journeyId': journey_id,
                'executionEngine': 'agentic',
                'status': 'completed',
                'totalDuration': total_duration_ms,
                'stepResults': step_results,
                'stepsCompleted': len(step_results),
                'stepsSuccessful': sum(1 for r in step_results if r.get('status') == 'success'),
                'stepsFailed': sum(1 for r in step_results if r.get('status') == 'error'),
                'customerProfile': customer_profile,
                'additionalFields': additional_fields,
                'traceMetadata': trace_metadata,
            },
        )


if __name__ == '__main__':
    import uvicorn
    uvicorn.run('langgraph_agent_service:app', host='0.0.0.0', port=int(os.getenv('LANGGRAPH_PORT', '8001')), reload=False)
