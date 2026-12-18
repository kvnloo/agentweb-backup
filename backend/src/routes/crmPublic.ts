import express, { Request, Response } from 'express';
import { crmDb } from '../services/db';
import {
  onPublicFormSubmitted,
  onPublicPageVisited,
} from '../services/contactCaptureHooks';
import { PUBLIC_LOGGABLE_EVENT_TYPES } from '../services/contactEventsDb';
import { externalCrmSyncService } from '../services/externalCrmSyncService';
import { suppressLeadSideEffects } from '../utils/sessionList';

const router = express.Router();

// Defensive bounds — a public endpoint is a spam target, so cap payload
// sizes and string lengths locally before persisting.
const MAX_EMAIL_LENGTH = 320; // RFC 5321
const MAX_SOURCE_RECORD_ID_LENGTH = 200;
const MAX_PAYLOAD_BYTES = 4096;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/crm/public/events
 * Body: { email, eventType, sourceRecordId, payload? }
 *
 * Logs a public-source activity-timeline event (currently: form.submitted,
 * page.visited). Dedup by sourceRecordId. No auth — anyone with the endpoint
 * can submit, so we only accept a narrow whitelist of event types and bound
 * every input field. Use this from landing-page form handlers and identified-
 * visitor beacons.
 */
router.post('/events', async (req: Request, res: Response) => {
  try {
    const { email, eventType, sourceRecordId, payload } = req.body ?? {};

    // ---- Validate email ---------------------------------------------------
    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ message: 'email is required' });
    }
    const trimmedEmail = email.trim();
    if (trimmedEmail.length > MAX_EMAIL_LENGTH) {
      return res.status(400).json({ message: 'email exceeds max length' });
    }
    if (!EMAIL_REGEX.test(trimmedEmail)) {
      return res.status(400).json({ message: 'email is malformed' });
    }

    // ---- Validate eventType (whitelist) -----------------------------------
    if (typeof eventType !== 'string' || !eventType) {
      return res.status(400).json({ message: 'eventType is required' });
    }
    if (!PUBLIC_LOGGABLE_EVENT_TYPES.has(eventType)) {
      return res.status(400).json({
        message: `eventType not allowed on public endpoint. Allowed: ${Array.from(
          PUBLIC_LOGGABLE_EVENT_TYPES
        ).join(', ')}`,
      });
    }

    // ---- Validate sourceRecordId ------------------------------------------
    if (typeof sourceRecordId !== 'string' || !sourceRecordId.trim()) {
      return res.status(400).json({ message: 'sourceRecordId is required' });
    }
    if (sourceRecordId.length > MAX_SOURCE_RECORD_ID_LENGTH) {
      return res.status(400).json({ message: 'sourceRecordId exceeds max length' });
    }

    // ---- Validate payload (optional object, size-capped) ------------------
    let normalisedPayload: Record<string, unknown> | undefined;
    if (payload !== undefined && payload !== null) {
      if (
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        (payload as any).constructor !== Object
      ) {
        return res.status(400).json({ message: 'payload must be a plain object' });
      }
      const serialised = JSON.stringify(payload);
      if (serialised.length > MAX_PAYLOAD_BYTES) {
        return res.status(400).json({
          message: `payload exceeds ${MAX_PAYLOAD_BYTES} bytes`,
        });
      }
      normalisedPayload = payload as Record<string, unknown>;
    }

    // ---- Dispatch to the right capture hook -------------------------------
    let result;
    if (eventType === 'form.submitted') {
      result = await onPublicFormSubmitted({
        email: trimmedEmail,
        sourceRecordId,
        formName:
          typeof normalisedPayload?.formName === 'string'
            ? (normalisedPayload.formName as string)
            : null,
        payload: normalisedPayload,
      });
    } else {
      // Guarded above by the whitelist — only page.visited reaches here.
      result = await onPublicPageVisited({
        email: trimmedEmail,
        sourceRecordId,
        url:
          typeof normalisedPayload?.url === 'string'
            ? (normalisedPayload.url as string)
            : null,
        referrer:
          typeof normalisedPayload?.referrer === 'string'
            ? (normalisedPayload.referrer as string)
            : null,
        payload: normalisedPayload,
      });
    }

    if (!result) {
      return res.status(500).json({ message: 'Failed to record event' });
    }

    return res.status(result.deduplicated ? 200 : 201).json({
      recorded: true,
      deduplicated: result.deduplicated,
      eventId: result.event.eventId,
      eventType: result.event.eventType,
    });
  } catch (error) {
    console.error('Error logging public CRM event:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

// GET /api/crm/public/lists/:listId/leads/:leadId/group-email-status
router.get('/lists/:listId/leads/:leadId/group-email-status', async (req: Request, res: Response) => {
  try {
    const { listId, leadId } = req.params;
    const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';

    if (!email) {
      return res.status(400).json({ message: 'Email query parameter is required' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    if ((lead.email || '').toLowerCase() !== email) {
      return res.status(403).json({ message: 'Email does not match lead record' });
    }

    const { isDoNotContact } = await import('../utils/leadContactStatus');
    return res.json({
      unsubscribed: lead.unsubscribedFromGroupEmail === true || isDoNotContact(lead),
      contactStatus: lead.contactStatus || (lead.unsubscribedFromGroupEmail === true ? 'unsubscribed' : 'active'),
      contactStatusReason: lead.contactStatusReason || undefined,
    });
  } catch (error) {
    console.error('Error checking group email status:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

// POST /api/crm/public/leads/:listId
// Public unauthenticated endpoint for landing page lead capture.
// Requires the list to have publicAccessEnabled=true.
router.post('/leads/:listId', async (req: Request, res: Response) => {
  try {
    const { listId } = req.params;
    const body = req.body ?? {};

    // Validate email
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (!email) {
      return res.status(400).json({ message: 'email is required' });
    }
    if (email.length > MAX_EMAIL_LENGTH) {
      return res.status(400).json({ message: 'email exceeds max length' });
    }
    if (!EMAIL_REGEX.test(email)) {
      return res.status(400).json({ message: 'email is malformed' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!list.publicAccessEnabled) {
      return res.status(403).json({ message: 'Public access not enabled for this list' });
    }

    // Only allow known safe fields — block any attempt to inject system fields
    const allowedFields = ['email', 'firstName', 'lastName', 'company', 'phone', 'title', 'website', 'linkedin', 'notes', 'source', 'customFields'];
    const leadData: Record<string, unknown> = { email };
    for (const field of allowedFields) {
      if (field !== 'email' && body[field] !== undefined) {
        leadData[field] = body[field];
      }
    }

    // ENG-2311: no HubSpot/Attio push for a session list (leadData is whitelisted above, so
    // the flag below is server-set, never body-controlled).
    const suppressSideEffects = suppressLeadSideEffects(list);
    let lead: any;
    try {
      // ENG-2321: concurrent same-email posts resolve to one row (an ordinary list; session lists are untouched).
      lead = await crmDb.createLead(listId, (suppressSideEffects ? { ...leadData, suppressSideEffects: true } : { ...leadData, emailUniqueCreate: true }) as any, 'form_fill');
    } catch (createErr: any) {
      if (!createErr?.duplicateEmail) throw createErr;
      // The email is already on this list (a repeat submission, or a concurrent one that won
      // the race). That is a visitor re-submitting a form, not a server fault: the generic
      // catch below turned it into a 500 for EVERY repeat. Report success without merging and
      // without echoing the existing leadId — this endpoint is unauthenticated, so letting a
      // caller overwrite an existing lead's fields (or learn its id) by guessing its email
      // would be a data-poisoning / enumeration vector the create-only contract never had.
      return res.status(200).json({ success: true, duplicate: true });
    }

    // Real-time push to any connected external CRM (HubSpot / Attio). Without
    // this, public-form leads only reached HubSpot on a manual push. Uses the
    // list owner's userId since this endpoint is unauthenticated. Fire-and-forget
    // — autoSyncLead swallows its own errors and no-ops when sync is off.
    if (!suppressSideEffects) {
      void externalCrmSyncService.autoSyncLead(list.userId, listId, lead, 'hubspot', 'created')
        .catch((err) => console.error('[crmPublic] HubSpot auto-sync error:', err?.message ?? err));
      void externalCrmSyncService.autoSyncLead(list.userId, listId, lead, 'attio', 'created')
        .catch((err) => console.error('[crmPublic] Attio auto-sync error:', err?.message ?? err));
    }

    return res.status(201).json({ leadId: (lead as any).leadId, success: true });
  } catch (error) {
    console.error('Error creating public lead:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

// POST /api/crm/public/lists/:listId/leads/:leadId/group-email-unsubscribe
router.post('/lists/:listId/leads/:leadId/group-email-unsubscribe', async (req: Request, res: Response) => {
  try {
    const { listId, leadId } = req.params;
    // ENG-2367: RFC 8058 one-click POSTs carry only `List-Unsubscribe=One-Click` in a
    // form-encoded body, so email/sig come from the signed header URL's query string.
    const body = req.body || {};
    const queryStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const email = body.email ?? queryStr(req.query.email);
    const sig = body.sig ?? queryStr(req.query.sig);
    const { feedback } = body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    // Authorisation check: prefer HMAC signature when present (signed URLs
    // produced by group-email send). Fall back to email-match for legacy
    // URLs in old emails.
    let signedEmail: string | undefined; // set only once the signature over this list, lead and address has been verified
    if (typeof sig === 'string' && sig.length > 0) {
      const { verifyUnsubscribeSignature } = await import('../utils/unsubscribeUrl');
      const ok = verifyUnsubscribeSignature({
        listId,
        leadId,
        email: typeof email === 'string' ? email.trim().toLowerCase() : '',
        sig,
      });
      if (!ok) {
        return res.status(403).json({ message: 'Invalid unsubscribe signature' });
      }
      signedEmail = email.trim().toLowerCase();
    } else if ((lead.email || '').toLowerCase() !== email.trim().toLowerCase()) {
      return res.status(403).json({ message: 'Email does not match lead record' });
    }

    const now = new Date().toISOString();
    const optOut = {
      unsubscribedFromGroupEmail: true,
      unsubscribedFromGroupEmailAt: now,
      contactStatus: 'unsubscribed' as const,
      contactStatusReason: 'opted-out' as const,
      contactStatusNote: feedback || undefined,
      contactStatusUpdatedAt: now,
      contactStatusUpdatedBy: 'lead-self',
    };
    // A signed link marks the row it was sent for, also when the row's address was changed since: that is usually the same person with a newer address, and a request to
    // stop must not be dropped. If it was a typo and a stranger clicked, the owner sees an opted-out lead and can set it back.
    await crmDb.updateLead(listId, leadId, optOut);

    // ENG-3401: a person opts out once, for every list of this customer, not only for the row the link names. Sequences and group emails check
    // only their own row, so the other rows with this address (same owner or their org, the do-not-contact guard's ownership rule) are marked too.
    // ONLY for a verified signature, and only while the row still holds the signed address: without a signature anyone who can add a lead to a
    // public list could opt a stranger out of every list, and after an address is corrected the old link speaks for the old address.
    // Best effort past the named row: the named row is already done; a failure is logged without the address and does not fail the request.
    if (signedEmail && String((lead as any).email ?? '').trim().toLowerCase() === signedEmail) try {
      const list: any = await crmDb.getLeadListById(listId);
      const owner = list?.userId ?? (lead as any)?.userId;
      if (owner) {
        const { ourLeadRowsFor } = await import('../services/contactGuard');
        const { isDoNotContact } = await import('../utils/leadContactStatus');
        // A row already do-not-contact keeps its own reason (bounced, compliance, ...).
        const others = (await ourLeadRowsFor([owner], signedEmail)).filter((r: any) => r?.listId && r?.leadId && !(r.listId === listId && r.leadId === leadId) && !isDoNotContact(r));
        const mark = (r: any) => crmDb.updateLead(r.listId, r.leadId, optOut);
        let failed = 0;
        for (let i = 0; i < others.length; i += 20) {
          const results = await Promise.allSettled(others.slice(i, i + 20).map((r: any) => mark(r).catch(() => mark(r)))); // one retry each
          failed += results.filter((r) => r.status === 'rejected').length;
        }
        if (failed > 0) console.error(`[crmPublic] unsubscribe: ${failed} of ${others.length} other rows of this person could not be marked`);
      }
    } catch (error) {
      console.error('[crmPublic] unsubscribe: other rows of this person could not be looked up:', error instanceof Error ? error.name : 'UnknownError');
    }

    return res.json({ message: 'Successfully unsubscribed' });
  } catch (error) {
    console.error('Error unsubscribing from group email:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

// POST /api/crm/public/lists/:listId/leads/:leadId/group-email-resubscribe
router.post('/lists/:listId/leads/:leadId/group-email-resubscribe', async (req: Request, res: Response) => {
  try {
    const { listId, leadId } = req.params;
    const { email, sig } = req.body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    // Authorisation: same shape as unsubscribe — re-enabling sends after a
    // lead opted out is a privilege-escalation surface, so prefer HMAC. Fall
    // back to email-match for legacy URLs.
    if (typeof sig === 'string' && sig.length > 0) {
      const { verifyUnsubscribeSignature } = await import('../utils/unsubscribeUrl');
      const ok = verifyUnsubscribeSignature({
        listId,
        leadId,
        email: typeof email === 'string' ? email.trim().toLowerCase() : '',
        sig,
      });
      if (!ok) {
        return res.status(403).json({ message: 'Invalid resubscribe signature' });
      }
    } else if ((lead.email || '').toLowerCase() !== email.trim().toLowerCase()) {
      return res.status(403).json({ message: 'Email does not match lead record' });
    }

    await crmDb.updateLead(listId, leadId, {
      unsubscribedFromGroupEmail: false,
      contactStatus: 'active',
      contactStatusReason: null,
      contactStatusNote: null,
      contactStatusUpdatedAt: new Date().toISOString(),
      contactStatusUpdatedBy: 'lead-self',
    });

    return res.json({ message: 'Successfully resubscribed' });
  } catch (error) {
    console.error('Error resubscribing to group email:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

export default router;
