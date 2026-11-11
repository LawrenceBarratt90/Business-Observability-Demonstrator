/**
 * Nemesis Agent routes — chaos injection via feature flags.
 */

import { Router, Request, Response } from 'express';
import {
  injectChaos, revertChaos, revertAll,
  getActiveFaults, getAvailableRecipes, smartChaos, generateSmartChaosPlan,
} from '../agents/gremlin/gremlinAgent.js';
import { ChaosType } from '../tools/chaos/chaosRecipes.js';
import { prepareSmartChaosRequest } from '../utils/smartChaosContract.js';

const router = Router();

/* POST /inject — inject chaos on a single service via feature flags */
router.post('/inject', async (req: Request, res: Response): Promise<void> => {
  try {
    const { type, target, intensity, duration, details, useLlm } = req.body;
    if (!type) { res.status(400).json({ error: 'type is required' }); return; }
    if (!target) { res.status(400).json({ error: 'target service is required' }); return; }

    const result = await injectChaos({
      type: type as ChaosType,
      target,
      intensity: intensity ?? 5,
      durationMs: (duration ?? 60) * 1000,
      details: details || {},
      useLlm,
    });
    res.json(result);
  } catch (err) {
    const error = err as Error & { details?: unknown };
    res.status(500).json({
      error: error.message || String(err),
      details: error.details || null,
    });
  }
});

/* POST /revert/:faultId — revert a specific fault */
router.post('/revert/:faultId', async (req: Request, res: Response): Promise<void> => {
  try {
    const ok = await revertChaos(req.params.faultId as string);
    res.json({ success: ok, faultId: req.params.faultId });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

/* POST /revert-all — revert everything */
router.post('/revert-all', async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await revertAll();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

/* GET /active — list all active faults */
router.get('/active', (_req: Request, res: Response): void => {
  res.json(getActiveFaults());
});

/* GET /recipes — list available chaos recipes */
router.get('/recipes', (_req: Request, res: Response): void => {
  res.json(getAvailableRecipes());
});

/* POST /smart — LLM-driven chaos selection */
router.post('/smart', async (req: Request, res: Response): Promise<void> => {
  try {
    const prepared = prepareSmartChaosRequest(req.body || {});
    if (!prepared.preflight.ok) {
      res.status(400).json({ error: 'Smart chaos preflight failed', ...prepared.preflight });
      return;
    }
    const result = await smartChaos(prepared.request);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

/* POST /smart-plan — preview a smart chaos plan without injecting */
router.post('/smart-plan', async (req: Request, res: Response): Promise<void> => {
  try {
    const prepared = prepareSmartChaosRequest(req.body || {});
    if (!prepared.preflight.ok) {
      res.status(400).json({ error: 'Smart chaos preflight failed', ...prepared.preflight });
      return;
    }
    const result = await generateSmartChaosPlan(prepared.request);
    res.json({ ...result, preflight: prepared.preflight });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

/* POST /smart-preflight — normalize and validate a smart chaos request without planning */
router.post('/smart-preflight', async (req: Request, res: Response): Promise<void> => {
  try {
    const prepared = prepareSmartChaosRequest(req.body || {});
    res.status(prepared.preflight.ok ? 200 : 400).json(prepared);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

export default router;
