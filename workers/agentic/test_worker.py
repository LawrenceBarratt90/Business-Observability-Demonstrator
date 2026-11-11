import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor
import httpx
from fastapi.testclient import TestClient
from server import create_agentic_worker, WorkerTelemetry
from worker_context import current_worker_context
from langgraph_step_service import execute_step, StepRequest, _run_model_span, resolve_deterministic_fault
from langgraph_agent_service import parse_step_payload, llm, STEP_RESULT_SCHEMA
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

TOKEN = 'synthetic-agentic-test-token-32chars'
HEADERS = {'Authorization': f'Bearer {TOKEN}'}


def job(company='Canary', execution='test-run:0'):
    return {'journey': {'companyName': company, 'journeyType': 'Checkout', 'executionEngine': 'agentic'},
            'step': {'stepName': 'Credit', 'serviceName': 'CreditService'}, 'executionId': execution,
            'payload': {'journeyId': execution.split(':')[0], 'additionalFields': {'currency': 'GBP', 'company': company}}}


class AgenticWorkerTests(unittest.TestCase):
    def test_targeted_error_rate_injects_and_recovers_without_changing_other_services(self):
        events = []
        enabled = True
        def flags(service, base):
            return {'errors_per_transaction': 1} if enabled and 'companya' in service else {}
        app = create_agentic_worker(TOKEN, lambda *args: events.append(args), flags_resolver=flags,
            executor=lambda payload: {'status': 'success'})
        with TestClient(app) as client:
            failed = client.post('/v1/steps/execute', json=job('CompanyA'), headers=HEADERS)
            self.assertEqual(failed.status_code, 500)
            self.assertTrue(failed.json()['chaosOutcome'])
            self.assertEqual(failed.json()['stepName'], 'Credit')
            self.assertEqual(failed.headers['x-worker-execution-id'], 'test-run:0')
            self.assertEqual(len(events), 1)
            self.assertEqual(client.post('/v1/steps/execute', json=job('CompanyB', 'other:0'), headers=HEADERS).status_code, 200)
            enabled = False
            self.assertEqual(client.post('/v1/steps/execute', json=job('CompanyA'), headers=HEADERS).status_code, 200)

    def test_handoffs_make_real_requests_with_previous_service_outbound_identity(self):
        exporter = InMemorySpanExporter()
        telemetry = WorkerTelemetry.__new__(WorkerTelemetry)
        telemetry.providers = {}
        telemetry.max_services = 10
        telemetry.lock = threading.Lock()
        telemetry.processor = SimpleSpanProcessor(exporter)
        requests = []
        def send(url, headers, json, timeout):
            requests.append(url)
            self.assertGreater(timeout, 0)
            return client.post(url, headers=headers, json=json)
        app = create_agentic_worker(TOKEN, lambda *args: None, telemetry=telemetry, http_sender=send,
            forward_url='http://testserver', executor=lambda payload: {'status': 'success', 'additionalFields': payload.additionalFields})
        steps = [{'stepName': f'Step{index}', 'serviceName': f'Step{index}Service'} for index in range(1, 7)]
        journey = {'companyName': 'Direct Flow', 'journeyType': 'Six Steps', 'executionEngine': 'agentic', 'steps': steps}
        with TestClient(app) as client:
            headers = dict(HEADERS)
            for index, step in enumerate(steps):
                body = {'journey': journey, 'step': step, 'executionId': f'direct-run:{index}',
                    'payload': {'journeyId': 'direct-run', 'stepIndex': index + 1, 'deadlineEpochMs': time.time() * 1000 + 30000}}
                if index:
                    body['callerStep'] = steps[index - 1]
                response = client.post('/v1/steps/dispatch' if index else '/v1/steps/execute', json=body, headers=headers)
                self.assertEqual(response.status_code, 200)
                headers['traceparent'] = response.headers['traceparent']
            spans = exporter.get_finished_spans()
            outbound = [span for span in spans if span.kind.name == 'CLIENT']
            self.assertEqual(len(requests), 5)
            self.assertEqual(len(outbound), 5)
            self.assertEqual(len({span.context.trace_id for span in spans}), 1)
            for index, span in enumerate(outbound):
                source = f'step{index + 1}service-directflow-sixsteps-agentic'
                target = f'step{index + 2}service-directflow-sixsteps-agentic'
                self.assertEqual(span.resource.attributes['service.name'], source)
                self.assertEqual(span.attributes['peer.service'], target)
                inbound = next(item for item in spans if item.name == 'POST /process' and item.resource.attributes['service.name'] == target)
                self.assertEqual(inbound.parent.span_id, span.context.span_id)

    def test_logical_services_export_primary_tags_and_refresh_metadata(self):
        exporter = InMemorySpanExporter()
        telemetry = WorkerTelemetry.__new__(WorkerTelemetry)
        telemetry.providers = {}
        telemetry.max_services = 2
        telemetry.lock = threading.Lock()
        telemetry.processor = SimpleSpanProcessor(exporter)
        payload = job('The Very Group')
        payload['journey'].update({'domain': 'very.co.uk', 'industryType': 'Retail & Finance'})
        app = create_agentic_worker(TOKEN, lambda *args: None, telemetry=telemetry,
            executor=lambda payload: {'status': 'success'})
        with TestClient(app) as client:
            self.assertEqual(client.post('/v1/steps/execute', json=payload, headers=HEADERS).status_code, 200)
            attributes = exporter.get_finished_spans()[0].resource.attributes
            self.assertEqual(attributes['primary_tags.company'], 'the_very_group')
            self.assertEqual(attributes['primary_tags.journey_type'], 'checkout')
            self.assertEqual(attributes['primary_tags.domain'], 'very_co_uk')
            self.assertEqual(attributes['primary_tags.industry'], 'retail___finance')
            for field in ['company', 'journey_type', 'domain', 'industry']:
                self.assertEqual(attributes[f'bizobs.primary.{field}'], attributes[f'primary_tags.{field}'])
            payload['journey']['industryType'] = 'Banking'
            self.assertEqual(client.post('/v1/steps/execute', json=payload, headers=HEADERS).status_code, 200)
            self.assertEqual(exporter.get_finished_spans()[-1].resource.attributes['primary_tags.industry'], 'banking')
            payload['journey'].pop('domain')
            payload['journey'].pop('industryType')
            self.assertEqual(client.post('/v1/steps/execute', json=payload, headers=HEADERS).status_code, 200)
            self.assertEqual(exporter.get_finished_spans()[-1].resource.attributes['primary_tags.domain'], 'unknown')
            self.assertEqual(exporter.get_finished_spans()[-1].resource.attributes['primary_tags.industry'], 'unknown')
            self.assertEqual(len(telemetry.providers), 2)

    def test_pool_model_uses_schema_constraints_without_forcing_success(self):
        self.assertEqual(llm.format, STEP_RESULT_SCHEMA)
        self.assertEqual(STEP_RESULT_SCHEMA['properties']['status']['enum'], ['success', 'warning', 'error'])
        self.assertIn('status', STEP_RESULT_SCHEMA['required'])
        self.assertEqual(STEP_RESULT_SCHEMA['properties']['result']['properties']['output']['type'], 'object')
        failed = parse_step_payload('{"status":"error","result":{"output":{"summary":"A valid business rejection"}},"error":"Rejected"}', {})
        self.assertEqual(failed['status'], 'error')
        self.assertEqual(failed['error'], 'Rejected')

    def test_model_read_timeout_retries_once(self):
        completion = '{"status":"success","result":{"stepCompleted":true,"duration_actual_ms":1,"metrics":{"processed":1,"succeeded":1,"failed":0},"output":{"summary":"Checkout passed"}},"error":null}'
        payload = StepRequest(journey={'companyName': 'Canary', 'journeyType': 'Checkout'},
            step={'stepName': 'Credit'})
        with patch('langgraph_step_service.time.sleep') as sleep, \
            patch.object(type(llm), 'invoke', side_effect=[httpx.ReadTimeout('stalled'), SimpleNamespace(content=completion)]) as invoke:
            result, parsed, _ = _run_model_span(payload.step, payload.journey, payload)
        self.assertEqual(invoke.call_count, 2)
        sleep.assert_called_once_with(1)
        self.assertIn('Checkout passed', result)
        self.assertEqual(parsed['status'], 'success')

    def test_model_busy_retries_with_backoff(self):
        class ModelBusyError(Exception):
            status_code = 503

        completion = '{"status":"success","result":{"stepCompleted":true,"duration_actual_ms":1,"metrics":{"processed":1,"succeeded":1,"failed":0},"output":{"summary":"Checkout passed"}},"error":null}'
        payload = StepRequest(journey={'companyName': 'Canary', 'journeyType': 'Checkout'},
            step={'stepName': 'Credit'})
        busy = ModelBusyError('server busy, maximum pending requests exceeded')
        with patch('langgraph_step_service.time.sleep') as sleep, \
            patch.object(type(llm), 'invoke', side_effect=[busy, busy, SimpleNamespace(content=completion)]) as invoke:
            result, parsed, _ = _run_model_span(payload.step, payload.journey, payload)
        self.assertEqual(invoke.call_count, 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [1, 2])
        self.assertIn('Checkout passed', result)
        self.assertEqual(parsed['status'], 'success')

    def test_chaos_blueprints_do_not_activate_faults_without_explicit_enablement(self):
        step = {'stepName': 'Discovery', 'chaosDirective': {'faultType': 'stale_price', 'targetField': 'price'}}
        self.assertIsNone(resolve_deterministic_fault(step, {}))
        self.assertIsNone(resolve_deterministic_fault(step, {'semanticFaultStepName': 'Discovery'}))
        activated = resolve_deterministic_fault(step, {'semanticFaultStepName': 'Discovery', 'semanticFaultEmitException': True,
            'semanticFaultType': 'stale_price', 'semanticFaultExceptionMessage': 'Synthetic active stale-price fault'})
        self.assertEqual(activated['status'], 'error')
        self.assertEqual(activated['faultType'], 'stale_price')
        enabled = resolve_deterministic_fault({**step, 'chaosDirective': {**step['chaosDirective'], 'enabled': True}}, {})
        self.assertEqual(enabled['status'], 'error')

    def test_model_output_shapes_are_preserved_without_false_success(self):
        text = parse_step_payload('{"status":"success","result":{"output":"A valid GBP order","duration_actual_ms":"150ms"},"error":null}', {})
        self.assertEqual(text['result']['output'], {'summary': 'A valid GBP order'})
        items = parse_step_payload('{"status":"warning","result":{"output":["one","two"]}}', {})
        self.assertEqual(items['status'], 'warning')
        self.assertEqual(items['result']['output'], {'items': ['one', 'two']})
        with self.assertRaises(ValueError):
            parse_step_payload('not-json', {})
        with self.assertRaises(ValueError):
            parse_step_payload('{"result":{"output":"no outcome"}}', {})

    def test_authentication_context_cleanup_and_drain(self):
        def execute(payload):
            return {'status': 'success', 'additionalFields': payload.additionalFields,
                    'scope': current_worker_context.get()['service_name']}
        app = create_agentic_worker(TOKEN, lambda *args: None, executor=execute)
        with TestClient(app) as client:
            self.assertEqual(client.post('/v1/steps/execute', json=job()).status_code, 401)
            response = client.post('/v1/steps/execute', json=job(), headers=HEADERS)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['additionalFields']['currency'], 'GBP')
            self.assertIsNone(current_worker_context.get())
            app.state.drain()
            self.assertEqual(client.post('/v1/steps/execute', json=job(), headers=HEADERS).status_code, 503)

    def test_concurrency_is_bounded_and_contexts_do_not_cross(self):
        entered = threading.Event()
        release = threading.Event()
        def execute(payload):
            entered.set()
            release.wait(5)
            return {'status': 'success', 'scope': current_worker_context.get()['service_name'],
                    'additionalFields': payload.additionalFields}
        app = create_agentic_worker(TOKEN, lambda *args: None, executor=execute, max_concurrency=1)
        with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(client.post, '/v1/steps/execute', json=job('CompanyA'), headers=HEADERS)
            self.assertTrue(entered.wait(5))
            self.assertEqual(client.post('/v1/steps/execute', json=job('CompanyB', 'other-run:0'), headers=HEADERS).status_code, 429)
            release.set()
            result = first.result(5)
            self.assertEqual(result.json()['additionalFields']['company'], 'CompanyA')
            second = client.post('/v1/steps/execute', json=job('CompanyB', 'other-run:0'), headers=HEADERS)
            self.assertEqual(second.json()['additionalFields']['company'], 'CompanyB')
            self.assertNotEqual(result.json()['scope'], second.json()['scope'])

    def test_failures_release_capacity_and_deadlines_are_enforced(self):
        def fail(payload):
            raise RuntimeError('Synthetic model failure')
        app = create_agentic_worker(TOKEN, lambda *args: None, executor=fail)
        with TestClient(app) as client:
            expired = job()
            expired['payload']['deadlineEpochMs'] = 1
            self.assertEqual(client.post('/v1/steps/execute', json=expired, headers=HEADERS).status_code, 408)
            self.assertEqual(client.post('/v1/steps/execute', json=job(), headers=HEADERS).status_code, 502)
            self.assertEqual(client.get('/health').json()['active'], 0)
            self.assertIsNone(current_worker_context.get())

    def test_targeted_semantic_flags_are_request_local(self):
        def flags(service, base):
            return {'semanticFaultType': 'zero_order_total', 'semanticFaultEmitException': True, 'orderTotal': 0} \
                if 'companya' in service else {}
        app = create_agentic_worker(TOKEN, lambda *args: None, flags_resolver=flags,
            executor=lambda payload: {'status': 'success', 'additionalFields': payload.additionalFields})
        with TestClient(app) as client:
            first = client.post('/v1/steps/execute', json=job('CompanyA'), headers=HEADERS)
            second = client.post('/v1/steps/execute', json=job('CompanyB', 'other:0'), headers=HEADERS)
            self.assertEqual(first.json()['additionalFields']['orderTotal'], 0)
            self.assertEqual(first.json()['additionalFields']['semanticFaultStepName'], 'Credit')
            self.assertNotIn('semanticFaultType', second.json()['additionalFields'])

    def test_real_executor_records_deterministic_business_exception(self):
        exporter = InMemorySpanExporter()
        provider = TracerProvider(shutdown_on_exit=False)
        provider.add_span_processor(SimpleSpanProcessor(exporter))
        tracer = provider.get_tracer('synthetic-business-fault-test')
        state = current_worker_context.set({'service_name': 'synthetic-fault-service', 'tracer': tracer,
            'send_event': lambda *args: None, 'execution_id': 'fault-test:0'})
        try:
            payload = StepRequest(journey={'companyName': 'Canary', 'journeyType': 'Fault'},
                step={'stepName': 'Checkout'}, additionalFields={'semanticFaultType': 'zero_order_total',
                'semanticFaultStepName': 'Checkout', 'semanticFaultEmitException': True, 'semanticFaultExceptionClass': 'ZeroOrderTotalBusinessRuleError',
                'semanticFaultExceptionMessage': 'Synthetic zero order total', 'orderTotal': 0})
            with patch('langgraph_step_service._run_model_span', return_value=('{}', {'status': 'success', 'result': {}}, 1)):
                result = execute_step(payload)
            self.assertEqual(result['status'], 'error')
            spans = exporter.get_finished_spans()
            self.assertTrue(any(event.name == 'exception' for span in spans for event in span.events))
        finally:
            current_worker_context.reset(state)
            provider.shutdown()


if __name__ == '__main__':
    unittest.main()