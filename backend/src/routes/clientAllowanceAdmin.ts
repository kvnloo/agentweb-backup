/**
 * ENG-528: read-only admin inspection of a client's LLM allowance.
 *
 * GET only. Allowance mutations (tier change, credit grant) are gated on a
 * production data-plane decision and are intentionally not exposed here.
 */
import express from 'express';
import { authenticateToken } from '../middleware/auth';
import { isAdmin } from '../middleware/admin';
import { userDb } from '../services/db';
import { getUserSubscriptionType } from '../services/subscriptionService';
import { checkTokenUsage, getUserTokenAllowance, getUserTokenUsage, resolveBillingUserId } from '../services/tokenUsageService';
import { ClientAllowanceError, inspectClientAllowance } from '../services/clientAllowanceAdminService';

const router = express.Router();
router.use(authenticateToken, isAdmin);

const deps = {
  getUserByEmail: userDb.getUserByEmail.bind(userDb),
  getUserById: userDb.getUserById.bind(userDb),
  resolveBillingUserId,
  getUserSubscriptionType,
  getUserTokenUsage,
  getUserTokenAllowance,
  // No options: a plain read never records a PAYG turn admission (ENG-668).
  checkTokenUsage: (userId: string) => checkTokenUsage(userId),
};

router.get('/client-allowance', async (req, res) => {
  try {
    return res.json(await inspectClientAllowance(String(req.query.email || ''), deps));
  } catch (error) {
    if (error instanceof ClientAllowanceError) {
      const status = error.code === 'CLIENT_NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ message: error.message, code: error.code });
    }
    console.error('[clientAllowanceAdmin] request failed:', error);
    return res.status(500).json({ message: 'Client allowance inspection failed' });
  }
});

export default router;
