import crypto from 'node:crypto';
import pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { matchesConfiguredBusinessFault, isValidatedModelRejection, isValidatedChaosOutcome } from '../../services/configured-business-fault.js';

export function schedulerJourneyKey(journey) {
  return crypto.createHash('sha256').update(JSON.stringify([journey.companyName.trim().toLowerCase(),
    journey.journeyType.trim().toLowerCase(), journey.executionEngine])).digest('hex');
}

export class SchedulerStore {
  constructor(config, { maxJourneys = 100, uncertainRunRetentionMs = 15 * 60_000 } = {}) {
    this.pool = new pg.Pool({ ...config, max: 8, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 });
    this.maxJourneys = maxJourneys;
    if (!Number.isFinite(uncertainRunRetentionMs) || uncertainRunRetentionMs < 1) {
      throw new Error('Uncertain run retention must be positive');
    }
    this.uncertainRunRetentionMs = uncertainRunRetentionMs;
  }

  async initialize() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS journeys (
      key TEXT PRIMARY KEY, definition JSONB NOT NULL, desired BOOLEAN NOT NULL DEFAULT true,
      generation INTEGER NOT NULL DEFAULT 1, rate DOUBLE PRECISION NOT NULL,
      next_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), end_at TIMESTAMPTZ,
      skipped BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp());
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, journey_key TEXT NOT NULL REFERENCES journeys(key), generation INTEGER NOT NULL,
        mode TEXT NOT NULL, definition JSONB NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        owner TEXT, fence BIGINT NOT NULL DEFAULT 0, lease_until TIMESTAMPTZ,
        next_step INTEGER NOT NULL DEFAULT 0, previous_results JSONB NOT NULL DEFAULT '{}',
        fields JSONB NOT NULL DEFAULT '{}', trace_headers JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), finished_at TIMESTAMPTZ);
      CREATE INDEX IF NOT EXISTS run_pending ON runs(state,mode,created_at);
      CREATE INDEX IF NOT EXISTS run_journey ON runs(journey_key,state);
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS outcome JSONB NOT NULL DEFAULT '{}';
      CREATE TABLE IF NOT EXISTS dispatch_outbox (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp());`);
  }

  async transaction(callback) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async start({ journey, ratePerMinute, endAt = null }) {
    if (!journey?.companyName?.trim() || !journey?.journeyType?.trim() || !['manual', 'agentic'].includes(journey.executionEngine) ||
        !Array.isArray(journey.steps) || !journey.steps.length || journey.steps.length > 100 ||
        journey.steps.some(step => !step.stepName || !step.serviceName) ||
        journey.executionBackend !== `${journey.executionEngine}-pool`) throw new Error('Explicit pooled journey definition is required');
    if (!Number.isFinite(ratePerMinute) || ratePerMinute <= 0 || ratePerMinute > (journey.executionEngine === 'agentic' ? 1 : 60)) {
      throw new Error('Load rate exceeds the supported mode limit');
    }
    if (endAt !== null && (!Number.isFinite(endAt) || endAt <= Date.now())) throw new Error('Load expiry must be in the future');
    const key = schedulerJourneyKey(journey);
    return this.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(914821)');
      const existing = (await client.query('SELECT * FROM journeys WHERE key=$1 FOR UPDATE', [key])).rows[0];
      const count = Number((await client.query("SELECT count(*) FROM journeys WHERE desired AND (end_at IS NULL OR end_at>clock_timestamp())")).rows[0].count);
      if (!existing?.desired && count >= this.maxJourneys) throw new Error('Active journey limit reached');
      const generation = existing ? existing.generation + 1 : 1;
        if (existing?.desired && isDeepStrictEqual(existing.definition, journey) && existing.rate === ratePerMinute &&
          (existing.end_at ? new Date(existing.end_at).getTime() : null) === endAt) {
        return { key, alreadyActive: true, generation: existing.generation };
      }
      await client.query(`INSERT INTO journeys(key,definition,rate,end_at,generation) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(key) DO UPDATE SET definition=EXCLUDED.definition,rate=EXCLUDED.rate,end_at=EXCLUDED.end_at,
        desired=true,generation=EXCLUDED.generation,next_at=clock_timestamp()`, [key, journey, ratePerMinute, endAt ? new Date(endAt) : null, generation]);
      return { key, alreadyActive: false, generation };
    });
  }

  async stop({ companyName, journeyType, mode, key } = {}) {
    const result = await this.pool.query(`UPDATE journeys SET desired=false,generation=generation+1
      WHERE desired AND ($1::text IS NULL OR lower(definition->>'companyName')=lower($1))
      AND ($2::text IS NULL OR lower(definition->>'journeyType')=lower($2))
      AND ($3::text IS NULL OR definition->>'executionEngine'=$3) AND ($4::text IS NULL OR key=$4) RETURNING key`,
    [companyName || null, journeyType || null, mode || null, key || null]);
    if (result.rowCount) await this.pool.query(`UPDATE runs r SET state='cancelled',finished_at=clock_timestamp()
      FROM journeys j WHERE r.journey_key=j.key AND NOT j.desired AND r.state IN ('pending','queued','uncertain')`);
    return result.rowCount;
  }

  async tick(limit = 100) {
    return this.transaction(async client => {
      await client.query('UPDATE journeys SET desired=false,generation=generation+1 WHERE desired AND end_at<=clock_timestamp()');
      await client.query("UPDATE runs SET state='uncertain',finished_at=clock_timestamp() WHERE state='active' AND lease_until<=clock_timestamp()");
      await client.query(`UPDATE runs SET state='cancelled',finished_at=clock_timestamp() FROM journeys j
        WHERE runs.journey_key=j.key AND runs.state IN ('pending','queued') AND (NOT j.desired OR runs.generation!=j.generation)`);
      await client.query(`UPDATE runs r SET state='cancelled',finished_at=clock_timestamp(),owner=NULL,lease_until=NULL,
        definition='{}'::jsonb,previous_results='{}'::jsonb,fields='{}'::jsonb,trace_headers='{}'::jsonb,
        outcome=r.outcome || jsonb_build_object('resolution','stale_uncertain_auto_cancelled')
        FROM journeys j WHERE r.journey_key=j.key AND r.state='uncertain' AND j.desired
        AND r.generation=j.generation AND r.finished_at<=clock_timestamp()-($1*interval '1 millisecond')`,
      [this.uncertainRunRetentionMs]);
      const due = (await client.query(`SELECT *,clock_timestamp() AS now FROM journeys WHERE desired AND next_at<=clock_timestamp()
        ORDER BY next_at FOR UPDATE SKIP LOCKED LIMIT $1`, [limit])).rows;
      const created = [];
      for (const journey of due) {
        const busy = (await client.query("SELECT id FROM runs WHERE journey_key=$1 AND state IN ('pending','queued','active','uncertain') LIMIT 1", [journey.key])).rowCount > 0;
        const ticks = Math.max(1, Math.floor((new Date(journey.now) - new Date(journey.next_at)) * journey.rate / 60000) + 1);
        await client.query("UPDATE journeys SET next_at=clock_timestamp()+($2*interval '1 millisecond'),skipped=skipped+$3 WHERE key=$1",
          [journey.key, 60000 / journey.rate, busy ? ticks : ticks - 1]);
        if (busy) continue;
        const id = crypto.randomUUID();
        const traceHeaders = {};
        await client.query('INSERT INTO runs(id,journey_key,generation,mode,definition,fields,trace_headers) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [id, journey.key, journey.generation, journey.definition.executionEngine, journey.definition, journey.definition.additionalFields || {}, traceHeaders]);
        await client.query('INSERT INTO dispatch_outbox(run_id,mode) VALUES($1,$2)', [id, journey.definition.executionEngine]);
        created.push(id);
      }
      return created;
    });
  }

  async claim(mode, owner, leaseSeconds = 120, runId = null) {
    return this.transaction(async client => {
      const row = (await client.query(`SELECT r.* FROM runs r JOIN journeys j ON j.key=r.journey_key
        WHERE r.state IN ('pending','queued') AND r.mode=$1 AND j.desired AND r.generation=j.generation
        AND (j.end_at IS NULL OR j.end_at>clock_timestamp()) AND ($2::text IS NULL OR r.id=$2)
        ORDER BY r.created_at FOR UPDATE OF r SKIP LOCKED LIMIT 1`, [mode, runId])).rows[0];
      if (!row) return null;
      const claimed = (await client.query(`UPDATE runs SET state='active',owner=$2,fence=fence+1,
        lease_until=clock_timestamp()+($3*interval '1 second') WHERE id=$1 RETURNING *`, [row.id, owner, leaseSeconds])).rows[0];
      if (!runId) await client.query("UPDATE dispatch_outbox SET state='sent' WHERE run_id=$1", [row.id]);
      return claimed;
    });
  }

  async renew(run, leaseSeconds = 120) {
    const result = await this.pool.query(`UPDATE runs r SET lease_until=clock_timestamp()+($4*interval '1 second')
      FROM journeys j WHERE r.id=$1 AND r.owner=$2 AND r.fence=$3 AND r.state='active'
      AND r.lease_until>clock_timestamp() AND j.key=r.journey_key AND j.desired AND j.generation=r.generation
      AND (j.end_at IS NULL OR j.end_at>clock_timestamp())`, [run.id, run.owner, run.fence, leaseSeconds]);
    return result.rowCount === 1;
  }

  async checkpoint(run, { nextStep, previousResults, fields, traceHeaders }) {
    const result = await this.pool.query(`UPDATE runs r SET next_step=$4,previous_results=$5,fields=$6,trace_headers=$7
      FROM journeys j WHERE r.id=$1 AND r.owner=$2 AND r.fence=$3 AND r.state='active' AND r.lease_until>clock_timestamp()
      AND j.key=r.journey_key AND j.desired AND j.generation=r.generation AND r.next_step=$4-1
      AND (j.end_at IS NULL OR j.end_at>clock_timestamp())`,
    [run.id, run.owner, run.fence, nextStep, previousResults, fields, traceHeaders]);
    return result.rowCount === 1;
  }

  async finish(run, state, outcome = {}) {
    if (!['completed', 'failed', 'uncertain', 'cancelled'].includes(state)) throw new Error('Invalid terminal run state');
    const result = await this.pool.query(`UPDATE runs SET state=$4,outcome=$5,finished_at=clock_timestamp(),owner=NULL,
      definition=CASE WHEN $4='uncertain' THEN definition ELSE '{}'::jsonb END,
      previous_results=CASE WHEN $4='uncertain' THEN previous_results ELSE '{}'::jsonb END,
      fields=CASE WHEN $4='uncertain' THEN fields ELSE '{}'::jsonb END
      WHERE id=$1 AND owner=$2 AND fence=$3 AND state='active' AND lease_until>clock_timestamp()`,
    [run.id, run.owner, run.fence, state, outcome]);
    return result.rowCount === 1;
  }

  async release(run) {
    return this.transaction(async client => {
      const result = await client.query(`UPDATE runs r SET state='pending',owner=NULL,lease_until=NULL
        FROM journeys j WHERE r.id=$1 AND r.owner=$2 AND r.fence=$3 AND r.state='active' AND r.lease_until>clock_timestamp()
        AND j.key=r.journey_key AND j.desired AND j.generation=r.generation
        AND (j.end_at IS NULL OR j.end_at>clock_timestamp()) RETURNING r.id`, [run.id, run.owner, run.fence]);
      if (result.rowCount) await client.query("UPDATE dispatch_outbox SET state='pending' WHERE run_id=$1", [run.id]);
      return result.rowCount === 1;
    });
  }

  async status() {
    const journeys = (await this.pool.query(`SELECT j.*,coalesce(r.completed,0)::int AS completed,coalesce(r.failed,0)::int AS failed,
      coalesce(r.uncertain,0)::int AS uncertain,coalesce(r.active,0)::int AS active,coalesce(r.pending,0)::int AS pending FROM journeys j
      LEFT JOIN LATERAL (SELECT count(*) FILTER(WHERE state='completed') AS completed,count(*) FILTER(WHERE state='failed') AS failed,
        count(*) FILTER(WHERE state='uncertain') AS uncertain,count(*) FILTER(WHERE state='active') AS active,
        count(*) FILTER(WHERE state IN ('pending','queued')) AS pending FROM runs WHERE journey_key=j.key AND generation=j.generation) r ON true
      WHERE j.desired ORDER BY j.created_at`)).rows;
    const outcomes = (await this.pool.query(`SELECT r.journey_key,r.outcome,r.state FROM runs r
      JOIN journeys j ON j.key=r.journey_key AND r.generation=j.generation WHERE r.state IN ('failed','uncertain') ORDER BY r.created_at DESC`)).rows;
    const definitions = new Map(journeys.map(row => [row.key, row.definition]));
    const latest = new Map();
    const unexpected = new Map();
    for (const row of outcomes) {
      if (!latest.has(row.journey_key)) latest.set(row.journey_key, row.outcome);
        if (row.state === 'uncertain' || !matchesConfiguredBusinessFault(definitions.get(row.journey_key) || {}, row.outcome) &&
          !isValidatedModelRejection(row.outcome) && !isValidatedChaosOutcome(row.outcome)) {
        unexpected.set(row.journey_key, (unexpected.get(row.journey_key) || 0) + 1);
      }
    }
    return { activeTests: journeys.length, maxActiveJourneys: this.maxJourneys, durable: true,
      tests: journeys.map(row => ({ id: row.key, lastFailure: latest.get(row.key) || null, unexpectedFailures: unexpected.get(row.key) || 0,
        companyName: row.definition.companyName, journeyType: row.definition.journeyType,
        executionEngine: row.definition.executionEngine, executionBackend: row.definition.executionBackend, stepsCount: row.definition.steps.length,
        ratePerMinute: row.rate, success: row.completed, errors: row.failed, uncertain: row.uncertain, inFlight: row.active > 0,
        queued: row.pending > 0, skipped: Number(row.skipped), generation: row.generation, startTime: row.created_at })) };
  }

  async prune() {
    await this.pool.query("DELETE FROM runs WHERE state IN ('completed','failed','cancelled') AND finished_at<clock_timestamp()-interval '24 hours'");
  }

  async resolveUncertain(id, action) {
    if (action !== 'cancel') throw new Error('Only explicit cancellation of uncertain runs is supported');
    return (await this.pool.query("UPDATE runs SET state='cancelled',finished_at=clock_timestamp() WHERE id=$1 AND state='uncertain'", [id])).rowCount === 1;
  }

  async close() { await this.pool.end(); }
}