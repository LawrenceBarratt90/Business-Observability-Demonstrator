import express from 'express';

export function createDtProxyRouter({ dtCredentials }) {
  const router = express.Router();

  function normalizeDtEnvironmentUrl(raw) {
    const input = String(raw || '').trim();
    if (!input) return '';
    try {
      const parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
      parsed.hostname = parsed.hostname.replace('.apps.', '.');
      parsed.pathname = '';
      parsed.search = '';
      parsed.hash = '';
      return `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, '');
    } catch {
      return input.replace(/\/+$/, '').replace('.apps.', '.').replace(/\/ui\/apps(?:\/.*)?$/i, '');
    }
  }

  async function dtProxyFetch(apiPath, params = {}) {
    const envUrl = normalizeDtEnvironmentUrl(dtCredentials.environmentUrl || process.env.DT_ENVIRONMENT || process.env.DYNATRACE_URL);
    const token = dtCredentials.apiToken || process.env.DT_PLATFORM_TOKEN || process.env.DYNATRACE_TOKEN || process.env.DT_API_TOKEN;

    if (!envUrl || !token) {
      return { error: 'Dynatrace credentials not configured. Use the Settings gear icon to set them.', configured: false };
    }

    const url = new URL(apiPath, envUrl);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Api-Token ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`DT API ${res.status}: ${text.substring(0, 300)}`);
    }

    return res.json();
  }

  router.get('/problems', async (req, res) => {
    try {
      const timeframe = req.query.from || 'now-2h';
      const status = req.query.status || undefined;
      const params = { from: timeframe, pageSize: '50' };
      if (status) params.problemSelector = `status("${status}")`;

      const data = await dtProxyFetch('/api/v2/problems', params);
      if (data.error) return res.json({ ok: false, problems: [], ...data });

      return res.json({ ok: true, problems: data.problems || [], totalCount: data.totalCount || 0 });
    } catch (err) {
      console.error('[DT Proxy] Problems fetch failed:', err.message);
      return res.json({ ok: false, problems: [], error: err.message });
    }
  });

  router.get('/problems/:problemId', async (req, res) => {
    try {
      const data = await dtProxyFetch(`/api/v2/problems/${req.params.problemId}`);
      if (data.error) return res.json({ ok: false, ...data });

      return res.json({ ok: true, problem: data });
    } catch (err) {
      console.error('[DT Proxy] Problem details fetch failed:', err.message);
      return res.json({ ok: false, error: err.message });
    }
  });

  router.get('/events', async (req, res) => {
    try {
      const timeframe = req.query.from || 'now-2h';
      const eventType = req.query.eventType || undefined;
      const params = { from: timeframe, pageSize: '50' };
      if (eventType) params.eventSelector = `eventType("${eventType}")`;

      const data = await dtProxyFetch('/api/v2/events', params);
      if (data.error) return res.json({ ok: false, events: [], ...data });

      return res.json({ ok: true, events: data.events || [], totalCount: data.totalCount || 0 });
    } catch (err) {
      console.error('[DT Proxy] Events fetch failed:', err.message);
      return res.json({ ok: false, events: [], error: err.message });
    }
  });

  router.get('/metrics', async (req, res) => {
    try {
      const { metricSelector, entitySelector, from } = req.query;
      if (!metricSelector) return res.status(400).json({ ok: false, error: 'metricSelector required' });

      const params = { metricSelector, from: from || 'now-30m', resolution: 'Inf' };
      if (entitySelector) params.entitySelector = entitySelector;

      const data = await dtProxyFetch('/api/v2/metrics/query', params);
      if (data.error) return res.json({ ok: false, ...data });

      return res.json({ ok: true, result: data.result || [] });
    } catch (err) {
      console.error('[DT Proxy] Metrics fetch failed:', err.message);
      return res.json({ ok: false, error: err.message });
    }
  });

  router.get('/entities', async (req, res) => {
    try {
      const { entitySelector, fields } = req.query;
      if (!entitySelector) return res.status(400).json({ ok: false, error: 'entitySelector required' });

      const params = { entitySelector, fields: fields || 'properties', pageSize: '50' };

      const data = await dtProxyFetch('/api/v2/entities', params);
      if (data.error) return res.json({ ok: false, ...data });

      return res.json({ ok: true, entities: data.entities || [], totalCount: data.totalCount || 0 });
    } catch (err) {
      console.error('[DT Proxy] Entities fetch failed:', err.message);
      return res.json({ ok: false, error: err.message });
    }
  });

  router.get('/logs', async (req, res) => {
    try {
      const { query, from, limit } = req.query;
      const params = {
        query: query || 'status="ERROR"',
        from: from || 'now-1h',
        limit: limit || '50',
        sort: '-timestamp',
      };

      const data = await dtProxyFetch('/api/v2/logs/search', params);
      if (data.error) return res.json({ ok: false, ...data });

      return res.json({ ok: true, results: data.results || [] });
    } catch (err) {
      console.error('[DT Proxy] Logs fetch failed:', err.message);
      return res.json({ ok: false, results: [], error: err.message });
    }
  });

  return router;
}
