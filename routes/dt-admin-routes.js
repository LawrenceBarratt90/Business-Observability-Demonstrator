import express from 'express';

export function createDtAdminRouter({
  dtCredentials,
  saveDtCredentialsToFile,
  clearDtCredentials,
  getMaskedToken,
  normalizeDtEnvironmentUrl,
}) {
  const router = express.Router();

  router.post('/dt-credentials', async (req, res) => {
    try {
      const { environmentUrl, apiToken } = req.body;

      if (!environmentUrl) {
        return res.status(400).json({
          ok: false,
          error: 'environmentUrl is required',
        });
      }

      if (!apiToken && !dtCredentials.apiToken) {
        return res.status(400).json({
          ok: false,
          error: 'apiToken is required (no existing token on server)',
        });
      }

      if (!environmentUrl.startsWith('https://') && !environmentUrl.startsWith('http://')) {
        return res.status(400).json({
          ok: false,
          error: 'Environment URL must start with https:// or http://',
        });
      }

      const cleanUrl = environmentUrl.replace(/\/+$/, '');

      dtCredentials.environmentUrl = cleanUrl;
      if (apiToken) {
        dtCredentials.apiToken = apiToken;
      }
      dtCredentials.configuredAt = new Date().toISOString();
      dtCredentials.configuredBy = 'ui';

      const tokenForPreview = apiToken || dtCredentials.apiToken;
      console.log(`[DT Credentials] Configured via UI: ${cleanUrl}`);

      await saveDtCredentialsToFile();

      return res.json({
        ok: true,
        environmentUrl: cleanUrl,
        tokenPreview: getMaskedToken(tokenForPreview),
        configuredAt: dtCredentials.configuredAt,
      });
    } catch (error) {
      console.error('[DT Credentials] Error:', error);
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  router.get('/dt-credentials/status', (req, res) => {
    const hasEnv = !!dtCredentials.environmentUrl;
    const hasToken = !!dtCredentials.apiToken;

    return res.json({
      ok: true,
      configured: hasEnv && hasToken,
      environmentUrl: dtCredentials.environmentUrl || null,
      tokenConfigured: hasToken,
      tokenPreview: hasToken ? getMaskedToken(dtCredentials.apiToken) : null,
      configuredAt: dtCredentials.configuredAt,
      configuredBy: dtCredentials.configuredBy,
      source: dtCredentials.configuredBy === 'env'
        ? 'Environment Variables'
        : dtCredentials.configuredBy === 'ui'
          ? 'UI Settings'
          : 'Not Configured',
    });
  });

  router.post('/dt-credentials/test', async (req, res) => {
    try {
      const envUrl = dtCredentials.environmentUrl;
      const token = dtCredentials.apiToken;

      if (!envUrl || !token) {
        return res.json({
          ok: false,
          error: 'Credentials not configured. Please save your Environment URL and API Token first.',
        });
      }

      const testPayload = {
        eventType: 'CUSTOM_INFO',
        title: 'BizObs Generator Connection Test',
        timeout: 5,
        properties: {
          source: 'BizObs Generator',
          'test.type': 'connection_verification',
          timestamp: new Date().toISOString(),
        },
      };

      const ingestBaseUrl = normalizeDtEnvironmentUrl(envUrl);
      const response = await fetch(`${ingestBaseUrl}/api/v2/events/ingest`, {
        method: 'POST',
        headers: {
          Authorization: `Api-Token ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(testPayload),
      });

      const body = await response.text();

      if (response.ok) {
        return res.json({
          ok: true,
          message: 'Connection successful! Test event sent to Dynatrace.',
          status: response.status,
          response: body,
        });
      }

      return res.json({
        ok: false,
        error: `Dynatrace returned ${response.status}: ${body}`,
        status: response.status,
      });
    } catch (error) {
      console.error('[DT Test] Connection test error:', error);
      return res.json({
        ok: false,
        error: `Connection failed: ${error.message}`,
      });
    }
  });

  router.delete('/dt-credentials', async (req, res) => {
    await clearDtCredentials();
    console.log('[DT Credentials] Cleared via UI');
    return res.json({ ok: true, message: 'Credentials cleared' });
  });

  return router;
}
