/**
 * /api/crm/call-list: a call list of outreach contacts, for a sales rep to phone the people being emailed (from one or more sequences, or from lead lists).
 *
 *   POST /export   { sequenceIds: [...] } (or { sequenceId }) or { listIds: [...] }, plus { timeZone } (the browser's IANA zone; dates are written in it)
 *                  -> the export, with signed download links (1 hour) to the call list and the do-not-contact file
 *   GET  /exports  ?sequenceId= | ?listId=  -> the caller's own recent exports, with fresh links
 *
 * Same permissions as the CRM list export (an editor of every list; the owner of every sequence). A delegated session acts as its target user; an aw_ key
 * as its owner. A share-link visitor's call (any session under a restriction profile) is refused on both routes: a visitor never takes the owner's
 * contacts away, nor sees what was exported.
 */
import express, { Request, Response } from 'express';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { CallListError, listCallListExports, runCallListExport } from '../services/callListExport/callListExportService';
import { defaultCallListDeps } from '../services/callListExport/callListSources';

const router = express.Router();
router.use(authenticateToken);

const VISITOR_REFUSAL = 'A call list cannot be exported from a shared link.';

router.post('/export', async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });
  if (authReq.restrictionProfile) return res.status(403).json({ code: 'forbidden', message: VISITOR_REFUSAL });
  try {
    const result = await runCallListExport(
      userId,
      { sequenceId: req.body?.sequenceId, sequenceIds: req.body?.sequenceIds, listIds: req.body?.listIds, timeZone: req.body?.timeZone },
      defaultCallListDeps(),
    );
    return res.json({ success: true, export: result });
  } catch (error: any) {
    if (error instanceof CallListError) return res.status(error.status).json({ code: error.code, message: error.message });
    console.error('[callListExport] export failed:', error?.name ?? 'error');
    return res.status(500).json({ message: 'Failed to export the call list' });
  }
});

router.get('/exports', async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });
  if (authReq.restrictionProfile) return res.status(403).json({ code: 'forbidden', message: VISITOR_REFUSAL });
  const one = (v: unknown) => (typeof v === 'string' && v.trim() && v.length <= 200 ? v.trim() : undefined);
  try {
    const history = await listCallListExports(userId, { sequenceId: one(req.query.sequenceId), listId: one(req.query.listId) }, defaultCallListDeps());
    return res.json({ history });
  } catch (error: any) {
    console.error('[callListExport] history failed:', error?.name ?? 'error');
    return res.status(500).json({ message: 'Failed to load previous call list exports' });
  }
});

export default router;
