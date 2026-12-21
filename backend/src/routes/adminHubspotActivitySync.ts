/**
 * Admin endpoints for the HubSpot activity sync (services/hubspotActivitySync.ts). Admin only; writes only from a person's own admin session.
 *   GET /api/admin/hubspot-activity-sync/:userId          the account's config, status, the kill switch and how many events wait
 *   PUT /api/admin/hubspot-activity-sync/:userId          { enabled?, mapping?, hubspotAccountId?, timeZone?, logTimeline?, createMissingContacts? }
 *                                                         enabling validates against the portal (reads only); refused with the problems
 *   PUT /api/admin/hubspot-activity-sync-kill-switch      { on: boolean }   stops (or resumes) every write by this feature, all accounts
 * The setting is per account scope: the user's organisation when they have one, otherwise the user (as outreach pause and reply stops). Every response
 * says so in `appliesTo`. Switched on without a mapping, an account writes the lead status (and the timeline) only: a mapping is always set explicitly.
 */
import express, { type Request, type RequestHandler, type Response } from 'express';
import { authenticateToken, personRequest } from '../middleware/auth';
import { isAdmin } from '../middleware/admin';
import { userDb } from '../services/db';
import { HubSpotService } from '../services/hubspotService';
import { scopeOf } from '../services/outreachStopStore';
import {
  getActivitySyncConfig, getActivitySyncStatus, isKillSwitchOn, isValidTimeZone, parseMapping, saveActivitySyncConfig, setKillSwitch,
  type ActivitySyncConfig,
} from '../services/hubspotActivitySettings';
import { pendingActivityCount } from '../services/hubspotActivityStore';
import { validateAgainstPortal } from '../services/hubspotActivitySync';

export interface AdminHubspotActivityDeps {
  auth?: RequestHandler[];
  createHubSpot?: (userId: string, accountId?: string) => Promise<HubSpotService>;
  userExists?: (userId: string) => Promise<boolean>;
}

const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function createAdminHubspotActivityRouter(deps: AdminHubspotActivityDeps = {}) {
  const router = express.Router();
  const auth = deps.auth ?? [authenticateToken, isAdmin];
  const createHubSpot = deps.createHubSpot ?? ((userId: string, accountId?: string) => HubSpotService.create(userId, accountId));
  const userExists = deps.userExists ?? (async (userId: string) => !!(await userDb.getUserById(userId)));
  const actor = (req: Request) => String((req as any).user?.email || (req as any).user?.userId || 'admin').slice(0, 200);
  const personOnly: RequestHandler = (req, res, next) => (personRequest(req) ? next() : res.status(403).json({ error: 'Only a person in their own admin session can change this.' }));

  /** Who the setting covers, in words: an org-wide setting uses each member's own (or the org's shared) connection to the chosen portal. */
  const appliesTo = (scope: string, portal?: string): string => (scope.startsWith('org:')
    ? `Every member of organisation ${scope.slice(4)}: each member's sends and replies are written to HubSpot account ${portal ?? '(not chosen yet)'} through that member's own connection to it or the organisation's shared one. A member with neither gets the outcome no_hubspot; nothing is written to any other HubSpot account.`
    : `This user only (no organisation). Their sends and replies are written to HubSpot account ${portal ?? '(not chosen yet)'}.`);

  const scopeFor = async (req: Request, res: Response): Promise<string | null> => {
    const userId = String(req.params.userId ?? '');
    if (!USER_ID.test(userId)) { res.status(400).json({ error: 'Invalid userId' }); return null; }
    if (!(await userExists(userId))) { res.status(404).json({ error: 'User not found' }); return null; }
    return scopeOf(userId);
  };

  router.get('/hubspot-activity-sync/:userId', ...auth, async (req, res) => {
    try {
      const scope = await scopeFor(req, res);
      if (!scope) return;
      const [config, status, killSwitch, pending] = await Promise.all([
        getActivitySyncConfig(scope, { fresh: true }), getActivitySyncStatus(scope), isKillSwitchOn({ fresh: true }), pendingActivityCount(scope).catch(() => null),
      ]);
      res.json({ scope, appliesTo: appliesTo(scope, config.hubspotAccountId), config, status, killSwitch, pending });
    } catch (err) {
      console.error('[admin hubspot-activity] read failed:', (err as Error)?.name);
      res.status(500).json({ error: 'Could not read the HubSpot activity sync settings.' });
    }
  });

  router.put('/hubspot-activity-sync/:userId', ...auth, personOnly, async (req, res) => {
    try {
      const scope = await scopeFor(req, res);
      if (!scope) return;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const current = await getActivitySyncConfig(scope, { fresh: true });
      const next: ActivitySyncConfig = { ...current };
      const problems: string[] = [];
      if (body.enabled !== undefined) { if (typeof body.enabled !== 'boolean') problems.push('enabled must be true or false'); else next.enabled = body.enabled; }
      if (body.logTimeline !== undefined) { if (typeof body.logTimeline !== 'boolean') problems.push('logTimeline must be true or false'); else next.logTimeline = body.logTimeline; }
      if (body.createMissingContacts !== undefined) {
        if (typeof body.createMissingContacts !== 'boolean') problems.push('createMissingContacts must be true or false');
        else next.createMissingContacts = body.createMissingContacts;
      }
      if (body.timeZone !== undefined) { if (!isValidTimeZone(body.timeZone)) problems.push('timeZone must be an IANA time zone'); else next.timeZone = body.timeZone; }
      if (body.hubspotAccountId !== undefined) {
        if (body.hubspotAccountId === null || body.hubspotAccountId === '') delete next.hubspotAccountId;
        else if (typeof body.hubspotAccountId === 'string' && /^\d{1,20}$/.test(body.hubspotAccountId)) next.hubspotAccountId = body.hubspotAccountId;
        else problems.push('hubspotAccountId must be a HubSpot portal id (digits)');
      }
      if (body.mapping !== undefined) { try { next.mapping = parseMapping(body.mapping); } catch (e) { problems.push((e as Error).message); } }
      if (problems.length) return res.status(400).json({ error: 'Invalid settings', problems });

      let validation: Awaited<ReturnType<typeof validateAgainstPortal>> | undefined;
      if (next.enabled) {
        let svc: HubSpotService;
        try {
          // Without an explicit hubspotAccountId this only succeeds when the user has exactly one HubSpot connection (several = refused, the admin must
          // choose); the portal it resolved to is then stored, so the worker never guesses.
          svc = await createHubSpot(String(req.params.userId), next.hubspotAccountId);
        } catch (e) {
          return res.status(400).json({ error: 'The HubSpot connection could not be used', problems: [String((e as Error)?.message ?? 'HubSpot is not connected').slice(0, 300)] });
        }
        validation = await validateAgainstPortal(svc, next);
        if (validation.problems.length) return res.status(400).json({ error: 'The mapping does not fit this HubSpot portal', problems: validation.problems, mapping: next.mapping });
        next.validatedAt = new Date().toISOString();
        if (!next.hubspotAccountId && svc.portalId) next.hubspotAccountId = svc.portalId; // pin the portal it was validated against
      }
      const saved = await saveActivitySyncConfig(scope, next, actor(req));
      console.log(`[admin hubspot-activity] ${scope} ${saved.enabled ? 'enabled' : 'disabled'} by an admin`);
      res.json({ scope, appliesTo: appliesTo(scope, saved.hubspotAccountId), config: saved, ...(validation ? { timeline: validation.timeline, grantedScopes: validation.grantedScopes ?? null } : {}) });
    } catch (err) {
      console.error('[admin hubspot-activity] write failed:', (err as Error)?.name);
      res.status(500).json({ error: 'Could not save the HubSpot activity sync settings.' });
    }
  });

  router.put('/hubspot-activity-sync-kill-switch', ...auth, personOnly, async (req, res) => {
    try {
      const on = (req.body as any)?.on;
      if (typeof on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
      await setKillSwitch(on, actor(req));
      console.log(`[admin hubspot-activity] kill switch ${on ? 'ON' : 'off'}`);
      res.json({ killSwitch: on });
    } catch (err) {
      console.error('[admin hubspot-activity] kill switch write failed:', (err as Error)?.name);
      res.status(500).json({ error: 'Could not change the kill switch.' });
    }
  });

  return router;
}

export default createAdminHubspotActivityRouter();
