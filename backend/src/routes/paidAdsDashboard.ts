import { Router, Response } from 'express';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { dashboardAccess, dashboardReport } from '../services/paidAdsDashboard/service';
import { DashboardError } from '../services/paidAdsDashboard/metrics';

const router = Router();
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
router.use(authenticateToken);
function failure(res: Response, error: unknown) {
  const code = error instanceof DashboardError ? error.code : 'unavailable';
  const status = code === 'unauthenticated' ? 401 : code === 'forbidden' ? 403 : code === 'invalid_query' ? 400 : 503;
  return res.status(status).json({ error: code });
}
router.get('/access', async (req, res) => {
  try {
    if (Object.keys(req.query).length) throw new DashboardError('invalid_query');
    return res.json(await dashboardAccess(req as AuthenticatedRequest));
  } catch (error) { return failure(res, error); }
});
router.get('/', async (req, res) => {
  try { return res.json(await dashboardReport(req as AuthenticatedRequest, req.query)); }
  catch (error) { return failure(res, error); }
});
export default router;
