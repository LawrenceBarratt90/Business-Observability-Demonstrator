import { SQSClient, SendMessageCommand, ReceiveMessageCommand, ChangeMessageVisibilityCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';

export function createSqsBroker({ store, queues, region, client = new SQSClient({ region, maxAttempts: 3,
  requestHandler: { connectionTimeout: 5000, requestTimeout: 10000 } }), owner, leaseSeconds = 120 }) {
  if (!queues.manual || !queues.agentic) throw new Error('Both manual and agentic queues are required');
  let dispatching = false;
  return {
    async dispatch() {
      if (dispatching) return;
      dispatching = true;
      try {
        for (let index = 0; index < 20; index++) {
          const sent = await store.transaction(async database => {
            const row = (await database.query(`SELECT o.run_id,o.mode FROM dispatch_outbox o JOIN runs r ON r.id=o.run_id
              WHERE o.state='pending' AND r.state IN ('pending','queued') ORDER BY o.created_at FOR UPDATE OF o SKIP LOCKED LIMIT 1`)).rows[0];
            if (!row) return false;
            const queueUrl = queues[row.mode];
            await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify({ runId: row.run_id, mode: row.mode }),
              ...(queueUrl.endsWith('.fifo') ? { MessageDeduplicationId: row.run_id, MessageGroupId: row.run_id } : {}) }));
            await database.query("UPDATE dispatch_outbox SET state='sent' WHERE run_id=$1", [row.run_id]);
            await database.query("UPDATE runs SET state='queued' WHERE id=$1 AND state='pending'", [row.run_id]);
            return true;
          });
          if (!sent) break;
        }
      } finally { dispatching = false; }
    },
    async receive(mode) {
      const response = await client.send(new ReceiveMessageCommand({ QueueUrl: queues[mode], MaxNumberOfMessages: 1,
        WaitTimeSeconds: 1, VisibilityTimeout: leaseSeconds }));
      const message = response.Messages?.[0];
      if (!message) return null;
      const ack = () => client.send(new DeleteMessageCommand({ QueueUrl: queues[mode], ReceiptHandle: message.ReceiptHandle }));
      let body;
      try { body = JSON.parse(message.Body); } catch { await ack(); return null; }
      if (body.mode !== mode || typeof body.runId !== 'string') { await ack(); return null; }
      const run = await store.claim(mode, owner, leaseSeconds, body.runId);
      if (!run) {
        const existing = (await store.pool.query('SELECT state FROM runs WHERE id=$1', [body.runId])).rows[0];
        if (!existing || !['pending', 'queued', 'active'].includes(existing.state)) await ack();
        return null;
      }
      return { run, ack, renew: () => client.send(new ChangeMessageVisibilityCommand({ QueueUrl: queues[mode],
        ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: leaseSeconds })) };
    },
    close: () => client.destroy?.(),
  };
}