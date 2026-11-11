import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { SchedulerStore } from './store.js';
import { createSqsBroker } from './sqs.js';

test('SQS outbox dispatch is atomic and duplicate delivery cannot acquire a second owner', async context => {
  const schema = `sqs_test_${crypto.randomBytes(8).toString('hex')}`;
  const store = new SchedulerStore({ host: 'postgres', user: 'bizobs', database: 'bizobs',
    password: fs.readFileSync('/run/secrets/postgres-password', 'utf8').trim(), options: `-c search_path=${schema}` });
  await store.pool.query(`CREATE SCHEMA ${schema}`);
  await store.initialize();
  context.after(async () => { await store.pool.query(`DROP SCHEMA ${schema} CASCADE`); await store.close(); });
  await store.start({ journey: { companyName: 'BrokerCanary', journeyType: 'Dispatch', executionEngine: 'manual', executionBackend: 'manual-pool',
    steps: [{ stepName: 'First', serviceName: 'FirstService' }] }, ratePerMinute: 1 });
  const [runId] = await store.tick();
  const sent = [];
  let deliveries = 0;
  const client = { async send(command) {
    sent.push(command);
    if (command.constructor.name === 'ReceiveMessageCommand') {
      deliveries++;
      return { Messages: [{ Body: JSON.stringify({ runId, mode: 'manual' }), ReceiptHandle: `receipt-${deliveries}` }] };
    }
    return {};
  } };
  const queues = { manual: 'https://sqs.test/manual.fifo', agentic: 'https://sqs.test/agentic.fifo' };
  const broker = createSqsBroker({ store, queues, owner: 'broker-owner', client });
  await broker.dispatch();
  await broker.dispatch();
  assert.equal(sent.filter(command => command.constructor.name === 'SendMessageCommand').length, 1);
  const send = sent.find(command => command.constructor.name === 'SendMessageCommand');
  assert.equal(send.input.MessageDeduplicationId, runId);
  assert.equal(send.input.MessageGroupId, runId);
  const first = await broker.receive('manual');
  assert.ok(first.run);
  assert.equal(await broker.receive('manual'), null);
  await first.renew();
  assert.ok(sent.some(command => command.constructor.name === 'ChangeMessageVisibilityCommand'));
  await store.finish(first.run, 'failed');
  await first.ack();
  assert.equal(await broker.receive('manual'), null);
  assert.ok(sent.some(command => command.constructor.name === 'DeleteMessageCommand'));
  broker.close();
});