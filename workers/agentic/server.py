import logging
import hmac
import json
import os
import re
import random
import threading
import time
from contextlib import asynccontextmanager
from typing import Any, Dict
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from opentelemetry import propagate, trace
from opentelemetry.trace import SpanKind, Status, StatusCode
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import ALWAYS_ON
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

os.environ['BIZOBS_WORKER_POOL_MODE'] = 'true'
from worker_context import current_worker_context
from langgraph_step_service import StepRequest, execute_step


class StepJob(BaseModel):
    journey: Dict[str, Any]
    step: Dict[str, Any]
    executionId: str = Field(min_length=1, max_length=200)
    payload: Dict[str, Any] = Field(default_factory=dict)

class HandoffJob(StepJob):
    callerStep: Dict[str, Any]


class WorkerTelemetry:
    def __init__(self, endpoint, max_services=1024):
        self.providers = {}
        self.max_services = max_services
        self.lock = threading.Lock()
        self.processor = BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint, timeout=10),
                                            max_queue_size=2048, max_export_batch_size=256, schedule_delay_millis=1000)
        primary = TracerProvider(resource=Resource.create({'service.name': 'bizobs-agentic-pool'}), shutdown_on_exit=False)
        primary.add_span_processor(self.processor)
        trace.set_tracer_provider(primary)

    def tracer(self, service_name, journey):
        normalize_tag = lambda value: re.sub(r'[^a-zA-Z0-9]', '_', str(value or 'unknown')).lower()
        primary_tags = {
            'primary_tags.company': normalize_tag(journey.get('companyName')),
            'primary_tags.journey_type': normalize_tag(journey.get('journeyType')),
            'primary_tags.domain': normalize_tag(journey.get('domain')),
            'primary_tags.industry': normalize_tag(journey.get('industryType')),
        }
        provider_key = (service_name, tuple(primary_tags.items()))
        with self.lock:
            if provider_key not in self.providers:
                if len(self.providers) >= self.max_services:
                    self.providers.pop(next(iter(self.providers)))
                provider = TracerProvider(resource=Resource.create({'service.name': service_name,
                    'service.instance.id': f"{os.getenv('HOSTNAME', 'local')}:{service_name}",
                    'bizobs.worker.pool': 'agentic', **primary_tags,
                    **{key.replace('primary_tags.', 'bizobs.primary.'): value for key, value in primary_tags.items()}
                    }), sampler=ALWAYS_ON, shutdown_on_exit=False)
                provider.add_span_processor(self.processor)
                self.providers[provider_key] = provider
            else:
                self.providers[provider_key] = self.providers.pop(provider_key)
            return self.providers[provider_key].get_tracer('bizobs.agentic-worker', '1.0.0')

    def close(self):
        self.processor.force_flush(timeout_millis=10000)
        self.processor.shutdown()


def logical_service_name(journey, step):
    normalize = lambda value: re.sub(r'[^a-z0-9]', '', str(value).lower())
    return '-'.join(normalize(value) for value in [step['serviceName'], journey['companyName'], journey['journeyType']]) + '-agentic'


def create_agentic_worker(auth_token, send_event, executor=execute_step, telemetry=None, max_concurrency=1,
                          flags_resolver=None, forward_url='http://127.0.0.1:8092', http_sender=None):
    if len(auth_token) < 32 or max_concurrency < 1:
        raise ValueError('Authentication and positive concurrency are required')
    lock = threading.Lock()
    active = set()
    forwarding = set()
    draining = threading.Event()

    @asynccontextmanager
    async def lifespan(app):
        yield
        draining.set()
        if telemetry:
            telemetry.close()

    app = FastAPI(lifespan=lifespan)

    @app.middleware('http')
    async def protect(request: Request, call_next):
        if request.url.path == '/health' and request.method == 'GET':
            return await call_next(request)
        supplied = request.headers.get('authorization', '').removeprefix('Bearer ')
        if not hmac.compare_digest(supplied.encode('utf8'), auth_token.encode('utf8')):
            return JSONResponse({'error': 'Worker authentication required'}, status_code=401)
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > 1024 * 1024:
                return JSONResponse({'error': 'Worker payload limit reached'}, status_code=413)
        request._body = bytes(body)
        return await call_next(request)

    @app.get('/health')
    def health():
        with lock:
            return JSONResponse({'status': 'draining' if draining.is_set() else 'ok', 'mode': 'agentic',
                'active': len(active), 'forwarding': len(forwarding), 'maxConcurrency': max_concurrency}, status_code=503 if draining.is_set() else 200)

    @app.post('/v1/steps/dispatch')
    def dispatch(job: HandoffJob, request: Request):
        position = job.payload.get('stepIndex')
        steps = job.journey.get('steps') or []
        if job.journey.get('executionEngine') != 'agentic' or not job.journey.get('companyName') or not job.journey.get('journeyType') \
                or type(position) is not int or position < 2 or position > len(steps):
            raise HTTPException(400, 'Handoff requires adjacent defined steps')
        caller = steps[position - 2]
        target = steps[position - 1]
        if any(job.callerStep.get(key) != caller.get(key) or job.step.get(key) != target.get(key)
               for key in ['stepName', 'serviceName']) or not job.payload.get('journeyId') \
                or job.executionId != f"{job.payload['journeyId']}:{position - 1}":
            raise HTTPException(400, 'Handoff step identity does not match the run')
        remaining = (job.payload.get('deadlineEpochMs', 0) - time.time() * 1000) / 1000
        if remaining <= 0:
            raise HTTPException(408, 'Handoff deadline expired')
        with lock:
            if draining.is_set():
                raise HTTPException(503, 'Worker draining')
            if job.executionId in forwarding:
                raise HTTPException(409, 'Handoff already in flight')
            if len(forwarding) >= max_concurrency:
                raise HTTPException(429, 'Handoff concurrency limit reached')
            forwarding.add(job.executionId)
        try:
            service_name = logical_service_name(job.journey, caller)
            target_name = logical_service_name(job.journey, target)
            tracer = telemetry.tracer(service_name, job.journey) if telemetry else trace.get_tracer('bizobs.agentic-worker-test')
            url = forward_url.rstrip('/') + f'/v1/services/{target_name}/process'
            parsed = urlparse(url)
            with tracer.start_as_current_span('POST /v1/steps/dispatch', context=propagate.extract(dict(request.headers)),
                    kind=SpanKind.SERVER, attributes={'http.request.method': 'POST', 'http.route': '/v1/steps/dispatch',
                        'journey.id': job.payload['journeyId'], 'journey.step.name': caller['stepName']}) as receiver:
                with tracer.start_as_current_span(f'POST /v1/services/{target_name}/process', kind=SpanKind.CLIENT,
                        attributes={'http.request.method': 'POST', 'http.method': 'POST', 'url.full': url, 'http.url': url,
                            'server.address': parsed.hostname, 'server.port': parsed.port or 80, 'peer.service': target_name,
                            'journey.id': job.payload['journeyId'], 'journey.step.name': caller['stepName']}) as span:
                    headers = {'Authorization': f'Bearer {auth_token}', 'Content-Type': 'application/json'}
                    propagate.inject(headers)
                    sender = http_sender or httpx.post
                    response = sender(url, headers=headers, json=job.model_dump(exclude={'callerStep'}), timeout=remaining)
                    span.set_attribute('http.response.status_code', response.status_code)
                    span.set_status(Status(StatusCode.OK if response.is_success else StatusCode.ERROR))
                    receiver.set_attribute('http.response.status_code', response.status_code)
                    receiver.set_status(Status(StatusCode.OK if response.is_success else StatusCode.ERROR))
                    result = response.json()
                    returned = {key: response.headers[key] for key in ['traceparent', 'tracestate', 'x-service-name', 'x-worker-execution-id']
                                if key in response.headers}
                    return JSONResponse(result, status_code=response.status_code, headers=returned)
        except Exception as error:
            raise HTTPException(502, 'Step handoff failed; execution outcome may be uncertain') from error
        finally:
            with lock:
                forwarding.discard(job.executionId)

    @app.post('/v1/steps/execute')
    @app.post('/v1/services/{logical_service}/process')
    def execute(job: StepJob, request: Request):
        if job.journey.get('executionEngine') != 'agentic' or not job.journey.get('companyName') or not job.journey.get('journeyType') \
                or not job.step.get('stepName') or not job.step.get('serviceName') or not job.payload.get('journeyId'):
            raise HTTPException(400, 'Explicit agentic journey, step and run identity are required')
        expected_name = logical_service_name(job.journey, job.step)
        if request.path_params.get('logical_service', expected_name) != expected_name:
            raise HTTPException(400, 'Logical service route does not match step identity')
        if job.payload.get('deadlineEpochMs', time.time() * 1000 + 1) <= time.time() * 1000:
            raise HTTPException(408, 'Execution deadline expired')
        with lock:
            if draining.is_set():
                raise HTTPException(503, 'Worker draining')
            if job.executionId in active:
                raise HTTPException(409, 'Execution already in flight')
            if len(active) >= max_concurrency:
                raise HTTPException(429, 'Agentic concurrency limit reached')
            active.add(job.executionId)
        try:
            service_name = logical_service_name(job.journey, job.step)
            tracer = telemetry.tracer(service_name, job.journey) if telemetry else trace.get_tracer('bizobs.agentic-worker-test')
            parent = propagate.extract(dict(request.headers))
            with tracer.start_as_current_span('POST /process', context=parent, kind=SpanKind.SERVER,
                    attributes={'http.request.method': 'POST', 'http.route': '/process',
                        'journey.company': job.journey['companyName'], 'journey.type': job.journey['journeyType'],
                        'journey.step.name': job.step['stepName'], 'journey.execution.engine': 'agentic',
                        'journey.id': job.payload['journeyId'], 'bizobs.execution.id': job.executionId}) as span:
                state = current_worker_context.set({'service_name': service_name, 'send_event': send_event,
                    'execution_id': job.executionId, 'tracer': tracer})
                try:
                    fields = {**(job.journey.get('additionalFields') or {}), **(job.payload.get('additionalFields') or {})}
                    flags = {}
                    if flags_resolver:
                        flags = flags_resolver(service_name, job.step['serviceName'])
                        for key in ['chaosId', 'chaosType', 'chaosExpiresAt', 'chaosTargetServiceId']:
                            if flags.get(key) is not None:
                                fields[key] = flags[key]
                        if flags.get('semanticFaultEmitException') is True:
                            fields.update({key: value for key, value in flags.items()
                                if key.startswith('semanticFault') or key in ['hasError', 'errorMessage', 'errorType',
                                    'orderTotal', 'transactionValue', 'taxAmount', 'discountApplied', 'approvalStatus',
                                    'approvalValidation', 'inventoryAvailable', 'inventoryCount', 'priceStatus', 'priceAgeDays']})
                            fields['semanticFaultStepName'] = job.step['stepName']
                    payload = StepRequest(journey={**job.journey, 'journeyId': job.payload['journeyId']}, step=job.step,
                        correlationId=job.payload.get('correlationId') or job.payload['journeyId'],
                        traceMetadata=job.payload.get('traceMetadata') or {}, customerProfile=job.payload.get('customerProfile') or {},
                        additionalFields=fields,
                        previousResults=job.payload.get('previousResults') or {}, steps=[], servicePortMap={}, stepIndex=0)
                    error_rate = min(1.0, max(0.0, float(flags.get('errors_per_transaction') or 0)))
                    injected = flags.get('semanticFaultEmitException') is not True and random.random() < error_rate
                    if injected:
                        message = f"Targeted feature-flag error at {job.step['stepName']}"
                        span.record_exception(RuntimeError(message))
                        result = {'status': 'error', 'stepName': job.step['stepName'], 'executionEngine': 'agentic',
                            'decisionSource': 'chaos', 'chaosOutcome': True, 'error': message, 'additionalFields': fields}
                        send_event('chaos-injection-failed', {'companyName': job.journey['companyName'],
                            'journeyType': job.journey['journeyType'], 'journeyId': job.payload['journeyId'],
                            'stepName': job.step['stepName'], 'serviceName': service_name, 'journeyStatus': 'error',
                            'executionEngine': 'agentic', 'executionBackend': 'agentic-pool', 'chaosOutcome': True,
                            'chaosId': fields.get('chaosId'), 'chaosType': fields.get('chaosType'),
                            'chaosExpiresAt': fields.get('chaosExpiresAt'),
                            'chaosTargetServiceId': fields.get('chaosTargetServiceId'), 'error': message,
                            'rqBody': json.dumps({'hasError': True, 'companyName': job.journey['companyName'],
                                'journeyType': job.journey['journeyType'], 'stepName': job.step['stepName']}),
                            'rsBody': json.dumps(result, default=str)}, dict(request.headers))
                    else:
                        result = executor(payload)
                    result['executionId'] = job.executionId
                    result['serviceName'] = service_name
                    headers = {'x-service-name': service_name, 'x-worker-execution-id': job.executionId}
                    propagate.inject(headers)
                    failed = result.get('status') == 'error'
                    status_code = 500 if injected else 422 if failed else 200
                    span.set_attribute('http.response.status_code', status_code)
                    span.set_status(Status(StatusCode.ERROR if failed else StatusCode.OK))
                    return JSONResponse(result, status_code=status_code, headers=headers)
                except Exception as error:
                    logging.getLogger('uvicorn.error').exception('Agentic step %s failed', job.step.get('stepName'))
                    span.record_exception(error)
                    span.set_status(Status(StatusCode.ERROR, str(error)))
                    raise HTTPException(502, 'Agentic execution or event persistence failed') from error
                finally:
                    current_worker_context.reset(state)
        finally:
            with lock:
                active.discard(job.executionId)

    app.state.drain = draining.set
    return app


def runtime_app():
    auth_token = open(os.environ['WORKER_AUTH_TOKEN_FILE'], encoding='utf8').read().strip()
    publisher_url = os.environ['EVENT_PUBLISHER_URL'].rstrip('/') + '/v1/events'
    client = httpx.Client(timeout=10)

    def send_event(event_type, fields, headers):
        pooled = current_worker_context.get()
        traceparent = (headers or {}).get('traceparent')
        parts = (traceparent or '').split('-')
        event = {'specversion': '1.0', 'id': pooled['execution_id'], 'source': 'bizobs.agentic', 'type': event_type,
            'time': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'data': {
                'event.category': 'Business Observability Demonstrator', **fields,
                'bizobs.event.id': pooled['execution_id'], 'bizobs.trace.id': parts[1] if len(parts) == 4 else '',
                'bizobs.span.id': parts[2] if len(parts) == 4 else '', 'executionBackend': 'agentic-pool'}}
        response = client.post(publisher_url, json={'event': event, 'traceparent': traceparent},
            headers={'Authorization': f'Bearer {auth_token}'})
        if response.status_code != 202:
            raise RuntimeError(f'Agentic event not durably accepted: HTTP {response.status_code} {response.text[:200]} traceparent={traceparent!r}')

    telemetry = WorkerTelemetry(os.environ['WORKER_OTLP_ENDPOINT'])
    controller_url = os.environ['CONTROLLER_URL'].rstrip('/')
    def flags_resolver(service_name, base_service):
        response = client.get(controller_url + '/api/feature_flag', params={'service': service_name, 'baseService': base_service}, timeout=5)
        response.raise_for_status()
        return response.json().get('flags') or {}
    return create_agentic_worker(auth_token, send_event, telemetry=telemetry,
                                 max_concurrency=int(os.getenv('WORKER_MAX_CONCURRENCY', '1')), flags_resolver=flags_resolver,
                                 forward_url=os.getenv('WORKER_FORWARD_URL', 'http://agentic-worker:8092'), http_sender=client.post)