import express, { Request, RequestHandler, Response } from 'express';
import { checkTaskSubscriberAccess } from '../services/taskSubscriberAccess';
import rateLimit from 'express-rate-limit';
import { signConfirmToken, signResubscribeToken, readConfirmToken, readResubscribeToken } from '../services/subscriberTokens';
import { parseSignupEmail, isStoredEmail, reserveJoinConfirmation, renderConfirmPage, tryBeginJoinSend } from '../services/subscriberSignup';
import { findSubscriberAnyCase, forgetSubscriberLookup } from '../services/subscriberLookup';
import cors from 'cors';
import { createTask, getTasks, getTask, updateTask, deleteTask, executeTask, getTaskExecutions, updateTaskExecution, respondToInteraction, getTaskExecution, getExecutionLog, generateShareToken, getExecutionWithToken, sendExecutionEmail, uploadFileToExecution, getPlacidEditorToken, generateFromTemplateToExecution, listPlacidTemplates, createRevisionExecution, updateReport, getTaskExecutionPublic } from '../controllers/tasks';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { taskDb, subscriberDb, orgDb } from '../services/db';
import multer from 'multer';
import { RequestHandler as ExpressRequestHandler } from 'express-serve-static-core';
import { isAdmin } from '../middleware/admin';
import { userDb } from '../services/db';
import { canViewItem, canEditItem, isFeatureEffectivelyEnabled } from '../services/orgShareService';
import { emailService } from '../services/emailService';
import { Storage, Bucket } from '@google-cloud/storage';
import { agentModeService } from '../services/agentModeService';
import AWS from 'aws-sdk';
import { dynamodb } from '../config/aws';
import { paginatedQuery } from '../utils/dynamoPagination';
import { TABLE_PREFIX } from '../config/constants';
import { ChatbotDB, ChatSession } from '../services/chatbotService';
import { scanMessagesForAssets } from '../utils/scanMessagesForAssets';
import { parseWithImagesQuery, applyWithImagesQuery } from '../utils/withImagesQuery';
import { approvalDb } from '../services/approvalDb';
import { getWorkspaceAssets, resolveWorkspaceMembers, getWorkspaceApprovalStatusByUrl, WorkspaceCaller } from '../utils/workspaceAssets';
import { MAX_FILE_SIZE } from '../config';
import { isSupportedFileType, getContentType } from '../utils/fileProcessor';
import { isS3Url, uploadFileToS3 } from '../utils/s3Utils';
import { fetchCallerUrlText } from '../utils/callerUrlFetch';
import { htmlToSearchableText } from '../utils/htmlSearchableText';
import { classifyReport, ReportType } from '../services/reportClassificationService';
// ENG-446: the single seam that puts canonical marketing-action payloads (ENG-445)
// on existing report/run envelopes. No surface parses or re-ranks on its own.
import { MarketingActionCarrier, normalizeMarketingActions } from '../services/marketingActionEnvelope';

interface AuthRequest extends Request {
  user?: { userId: string; email: string };
}

const router = express.Router();
const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE, // 100MB limit to support larger video uploads
  },
});

// Initialize GCS with service account credentials
import { getGCSPPrivateKey } from '../utils/secretsManager';
import { requireUsageAdmission } from '../middleware/emmaTokenBudget';
import { senderAddressProblem, SENDER_NOT_ALLOWED_CODE } from '../services/senderAddressPolicy';

// For Elastic Beanstalk deployment:
// 1. Replace all newlines in the private key with [NEWLINE]
// 2. Example format:
//    -----BEGIN PRIVATE KEY-----[NEWLINE]MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9QFi67K6Z...[NEWLINE]...[NEWLINE]-----END PRIVATE KEY-----[NEWLINE]

// Initialize storage with async function to get private key
let storage: Storage;

// Initialize storage when needed
async function initializeStorage() {
  if (!storage) {
    const privateKey = await getGCSPPrivateKey();
    storage = new Storage({
      projectId: process.env.GCS_PROJECT_ID,
      credentials: {
        client_email: process.env.GCS_CLIENT_EMAIL,
        private_key: privateKey
      }
    });
  }
  return storage;
}


// Ensure bucket exists
const BUCKET_NAME = process.env.GCS_BUCKET_NAME || 'agentweb-knowledge-base-dev';
const PRIVATE_BUCKET_NAME = process.env.GCS_BUCKET_NAME_PRIVATE || 'agentweb-knowledge-base-private-dev';
const s3 = new AWS.S3({
  region: process.env.AWS_REGION || 'us-west-2',
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
});

const S3_KEY_PREFIX = 's3:';

type FileRequest = AuthenticatedRequest & {
  file?: Express.Multer.File;
};

/**
 * Build the response payload for the HTML-reports endpoint.
 *
 * Two responsibilities, both on a detached copy of `result`:
 *  1. Strip searchableText (pre-existing behavior). In-place deletion would race
 *     with the background enrichment that also writes file.searchableText on the
 *     same objects (microtask ordering puts the route handler continuation
 *     between the enrichment's fetch batch and its persist section). The JSON
 *     round-trip creates a separate serialized copy so the live result objects
 *     used by enrichment/classify are untouched.
 *  2. ENG-446: normalize each report file's canonical marketing-action list, so
 *     every consumer receives the ids and order the report source selected —
 *     and an explicit empty list for legacy reports that carry none. Consumers
 *     render this; they never re-rank or regenerate it.
 */
export function buildHtmlReportsResponsePayload(
  result: Record<string, any>
): Record<string, any> {
  const responsePayload = JSON.parse(JSON.stringify(result));
  for (const task of Object.values(responsePayload) as any[]) {
    for (const execution of task.executions || []) {
      const files: ResultFile[] = execution.result_files || [];
      files.forEach((file, index) => {
        delete file.searchableText;
        files[index] = normalizeMarketingActions(file);
      });
    }
  }
  return responsePayload;
}

interface ResultFile extends MarketingActionCarrier {
  url: string;
  filename: string;
  token: string;
  is_html?: boolean;
  is_favorited?: boolean;
  is_archived?: boolean;
  reportType?: 'creative' | 'research' | 'performance';
  searchableText?: string;
  feedback?: {
    type: 'like' | 'dislike';
    reasons?: string[];
    comment?: string;
    timestamp: string;
    userId: string;
  };
  placid_config?: {
    template_uuid: string;
    layers: Record<string, Record<string, string | boolean | number>>;
    source_image_url?: string;
    original_filename?: string;
  };
}

// Public routes (no authentication required)
router.get('/execution/:executionId/token/:token', getExecutionWithToken);
router.get('/:id/executions/:executionId/log', getExecutionLog);
router.get('/:id/executions/:executionId/public', getTaskExecutionPublic);
// The public status check answers for any task id and address: slow down anyone walking through them (the unsubscribe page makes one call).
const statusIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests from this connection. Please try again later.' },
});

// Check subscriber status (public - no authentication required)
router.get('/:taskId/subscribers/:email/status', statusIpLimiter, async (req, res) => {
  try {
    const { taskId, email } = req.params;
    
    // Get the specific subscriber
    const subscriber = await subscriberDb.getTaskSubscriberByEmail(taskId, email);
    if (!subscriber) {
      return res.status(404).json({ message: 'Subscriber not found for this task' });
    }
    
    // ENG-2991: public, so only what the unsubscribe page needs. The feedback text someone wrote when unsubscribing, and the dates, stay private.
    res.json({
      email: subscriber.email,
      unsubscribed: subscriber.unsubscribed || false
    });
  } catch (error: any) {
    console.error('Error checking subscriber status:', error);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// Get task name (public)
router.get('/:id/name', async (req, res) => {
  try {
    const { id: taskId } = req.params;
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }
    res.json({ name: task.name });
  } catch (error: any) {
    console.error('Error getting task name:', error);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// Public unsubscribe/undo calls write to a table anyone can name an address in: bound what one connection can do. The limit is generous
// because a shared address (an office, a campus, a mobile network) can legitimately hold many people opting out in the same hour, and one
// counter covers both calls and every task.
const optOutIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests from this connection. Please try again later.' },
});

// Soft unsubscribe from task (public)
router.post('/:taskId/unsubscribe', optOutIpLimiter, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { email, feedback } = req.body;

    if (!isStoredEmail(email)) {
      return res.status(400).json({ message: 'Email is required' });
    }

    // Check if subscriber exists
    const subscriber = await subscriberDb.getTaskSubscriberByEmail(taskId, email, true);
    
    if (!subscriber) {
      return res.status(404).json({ message: 'Subscriber not found for this task' });
    }

    // ENG-2991: the undo token is what lets someone switch mail back on, so it goes only to the caller whose request really changes the row
    // from subscribed to unsubscribed (one atomic update). Repeating the call for an address that has already opted out, or racing a
    // person's own unsubscribe, gets no token.
    const unsubscribeIfActive = () => subscriberDb.softUnsubscribe(taskId, email, typeof feedback === 'string' ? Array.from(feedback).slice(0, 2000).join('') : undefined, { onlyIfActive: true });
    let updated: any = null;
    for (let attempt = 0; attempt < 3 && !updated; attempt++) {
      updated = await unsubscribeIfActive();
      if (updated) break;
      // Already opted out. Give the opt-out a new nonce, which voids any undo token that was handed out for the earlier one: someone who
      // unsubscribed this address just before the person did must not keep a token that undoes the person's own opt-out. The time of the
      // opt-out is left alone (it is the record, and the rule for confirmation links depends on it). If the refresh cannot be made the caller
      // is told to try again (it can be repeated safely): answering "done" would leave the earlier token alive.
      let refreshed: boolean;
      try {
        refreshed = await subscriberDb.refreshOptOut(taskId, email);
      } catch (refreshError: any) {
        console.error('Could not refresh an existing opt-out:', refreshError?.code || refreshError?.name || 'error');
        return res.status(503).json({ message: 'Something went wrong. Please try again.' });
      }
      if (refreshed) return res.json({ message: 'Already unsubscribed' });
      // Not opted out any more, or gone. If the owner removed the address in the meantime there is nothing to unsubscribe.
      if (!(await subscriberDb.getTaskSubscriberByEmail(taskId, email, true))) {
        return res.status(404).json({ message: 'Subscriber not found for this task' });
      }
      // It was put back to subscribed in between: this person asked to unsubscribe, so try that again.
    }
    if (!updated) {
      return res.status(503).json({ message: 'Something went wrong. Please try again.' });
    }
    if (typeof updated.optOutNonce !== 'string' || !updated.optOutNonce) {
      return res.json({ message: 'Successfully unsubscribed' });
    }
    // The unsubscribe page's "undo" needs this token. It is tied to this opt-out and this exact address, so it stops working once the person
    // opts out again or has been put back.
    res.json({ message: 'Successfully unsubscribed', resubscribeToken: signResubscribeToken(taskId, email, updated.optOutNonce) });
  } catch (error: any) {
    console.error('Error unsubscribing:', error);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// Resubscribe to task (public): undoes an opt-out, with the token the unsubscribe call returned for that opt-out
router.post('/:taskId/resubscribe', optOutIpLimiter, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { email, token } = req.body;

    if (!isStoredEmail(email)) {
      return res.status(400).json({ message: 'Email is required' });
    }

    // ENG-2991: this used to reverse an unsubscribe from just a task id and an email, so anyone could re-enable mail to an address that had
    // opted out. It needs the undo token for this address and this opt-out (the owner-only route below needs no token).
    const expired = () => res.status(403).json({ message: 'This resubscribe option has expired. To receive updates again, subscribe from the form.' });
    const claim = readResubscribeToken(token);
    if (!claim || claim.taskId !== taskId || claim.email !== email) {
      return expired();
    }

    // The row must still be opted out by the very opt-out the token was issued for (an address that has been put back, opted out again, or
    // opted out again by a repeat call since, no longer carries that nonce).
    const subscriber = await subscriberDb.getTaskSubscriberByEmail(taskId, email, true);
    if (!subscriber) {
      return res.status(404).json({ message: 'Subscriber not found for this task' });
    }
    if (subscriber.unsubscribed !== true || subscriber.optOutNonce !== claim.optOutNonce) {
      return expired();
    }

    // One atomic step: it applies only while the row is still opted out by exactly the opt-out this token undoes.
    const done = await subscriberDb.resubscribe(taskId, email, { onlyIfOptOutNonce: claim.optOutNonce });
    if (!done) {
      return expired();
    }
    res.json({ message: 'Successfully resubscribed' });
  } catch (error: any) {
    console.error('Error resubscribing:', error);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// ENG-2991: public double opt-in. The join form only asks for a confirmation email; the subscriber is created when the person confirms from it.
const joinIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many sign-up attempts from this connection. Please try again later.' },
});

const sendConfirmPage = (res: Response, status: number, page: string) =>
  res.status(status).set({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
    // Not the API's usual no-referrer: under that policy browsers label a form POST (even one to the same site) `Origin: null`, and the global
    // CORS check rejects that with 403, so the Confirm button would never work (the same trap routes/zoma.ts documents). same-origin still
    // never sends a referrer anywhere else. The page has no script, image or external link, so nothing else is allowed.
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  }).type('html').send(page);
const expiredLinkPage = () =>
  renderConfirmPage({ title: 'This link has expired', message: 'This confirmation link is invalid or has expired. Please subscribe again from the form.' });

// The confirm routes are public and each call reads the database. A link is reusable for 48 hours, so bound what one connection may do. The
// limit is generous because mail scanners and link previews open every link in a message, often from one shared gateway address.
const confirmIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    sendConfirmPage(res, 429, renderConfirmPage({ title: 'Too many requests', message: 'There have been a lot of requests from your connection. Please try again in a little while.' })),
});

// Confirm a subscription, step 1 (public: the signed link from the confirmation email). It only shows a page with a button. Mail scanners and
// link previews open every link in a message (and a HEAD request lands here too), so opening the link must not change anything.
router.get('/:taskId/subscribers/confirm', confirmIpLimiter, async (req, res) => {
  try {
    const { taskId } = req.params;
    const claim = readConfirmToken(req.query.token);
    const task = claim && claim.taskId === taskId ? await taskDb.getTaskById(taskId) : null;
    if (!claim || !task) {
      return sendConfirmPage(res, 400, expiredLinkPage());
    }
    return sendConfirmPage(res, 200, renderConfirmPage({
      title: 'Confirm your subscription',
      message: `Confirm that you want to receive email updates for ${task.name || 'this task'}.`,
      form: { action: `/api/tasks/${encodeURIComponent(taskId)}/subscribers/confirm`, token: String(req.query.token), button: 'Confirm subscription' },
    }));
  } catch (error: any) {
    console.error('Error showing subscription confirmation:', error);
    return sendConfirmPage(res, 500, renderConfirmPage({ title: 'Something went wrong', message: 'We could not open this link. Please try again in a moment.' }));
  }
});

// Confirm a subscription, step 2: the button on that page.
router.post('/:taskId/subscribers/confirm', confirmIpLimiter, async (req, res) => {
  try {
    const { taskId } = req.params;
    const claim = readConfirmToken(req.body?.token);
    const task = claim && claim.taskId === taskId ? await taskDb.getTaskById(taskId) : null;
    if (!claim || !task) {
      return sendConfirmPage(res, 400, expiredLinkPage());
    }
    // Rows are stored exactly as typed. The link carries the lower-cased address, so look for that row first and otherwise for the same
    // address in any letter case (an older sign-up, or an import), so the person is not added a second time under another spelling.
    let existing = await subscriberDb.getTaskSubscriberByEmail(taskId, claim.email, true);
    if (!existing) {
      // The address list is read once for everyone who asks within 10 seconds, with only the fields needed (see services/subscriberLookup.ts),
      // and the matching row is then read again so what is decided below is not based on the cached copy.
      const sameAddress = await findSubscriberAnyCase(taskId, claim.email);
      if (sameAddress) existing = await subscriberDb.getTaskSubscriberByEmail(taskId, sameAddress.email, true);
    }
    // A link sent before the person unsubscribed must not switch the mail back on (a forwarded email or a rescan would otherwise do it).
    if (existing?.unsubscribed && !(Date.parse(existing.unsubscribedAt) <= claim.issuedAtMs)) {
      return sendConfirmPage(res, 400, renderConfirmPage({
        title: 'This link is no longer valid',
        message: 'You unsubscribed after this link was sent. To receive updates again, use the sign-up form.',
      }));
    }
    let changed = false;
    if (!existing) {
      try {
        await subscriberDb.addSubscriber(taskId, claim.email);
        changed = true;
      } catch (e: any) {
        if (!/already subscribed|already in the subscriber list/i.test(String(e?.message))) throw e;
      }
    } else if (existing.unsubscribed) {
      // One atomic step that applies only while the row is still opted out at the time just checked: a person who opts out again between the
      // check above and this write is not switched back on.
      const switchedOn = await subscriberDb.resubscribe(taskId, existing.email, { onlyIfUnsubscribedAt: existing.unsubscribedAt });
      if (!switchedOn) {
        return sendConfirmPage(res, 400, renderConfirmPage({
          title: 'This link is no longer valid',
          message: 'You unsubscribed after this link was sent. To receive updates again, use the sign-up form.',
        }));
      }
      changed = true;
    }
    if (changed) {
      forgetSubscriberLookup(taskId);
      emailService.sendSubscriberWelcomeEmail(existing?.email || claim.email, taskId).catch((emailError) => {
        console.error('Failed to send welcome email (subscription still succeeded):', emailError);
      });
    }
    return sendConfirmPage(res, 200, renderConfirmPage({
      title: "You're subscribed",
      message: `You will now receive updates for ${task.name || 'this task'}. You can unsubscribe at any time from any email we send.`,
    }));
  } catch (error: any) {
    console.error('Error confirming subscription:', error);
    return sendConfirmPage(res, 500, renderConfirmPage({ title: 'Something went wrong', message: 'We could not confirm your subscription. Please try again in a moment.' }));
  }
});

// Public endpoint for embed code/widget subscriptions (sends a confirmation email; the welcome email follows the confirmation)
// Use CORS middleware to allow requests from any origin (for embed code)
router.post('/:taskId/subscribers/join', cors({
  origin: '*',
  methods: ['POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
  credentials: false
}), joinIpLimiter, async (req, res) => {
  try {
    const { taskId } = req.params;
    const parsed = parseSignupEmail(req.body?.email);
    if (!parsed.ok) {
      return res.status(400).json({ message: parsed.reason === 'missing' ? 'Email is required' : 'Invalid email format' });
    }
    const email = parsed.email;

    // ENG-2991: only a real task can be joined (this used to write a row for any task id).
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Nobody is subscribed yet: ask the address to confirm. An address that is already subscribed gets nothing and the same answer, so the
    // join form cannot be used to find out who subscribes. (Rows are stored exactly as typed, so look for the address as typed and lower-cased.)
    const lower = email.toLowerCase();
    const existing = (await subscriberDb.getTaskSubscriberByEmail(taskId, email))
      || (lower !== email ? await subscriberDb.getTaskSubscriberByEmail(taskId, lower) : null);
    const alreadyActive = Boolean(existing && !existing.unsubscribed);
    if (!alreadyActive) {
      const base = (process.env.BACKEND_URL || 'https://api.agentweb.pro').replace(/\/+$/, '');
      const confirmUrl = `${base}/api/tasks/${encodeURIComponent(taskId)}/subscribers/confirm?token=${encodeURIComponent(signConfirmToken(taskId, email))}`;
      const endSend = tryBeginJoinSend();
      let reservation: ReturnType<typeof reserveJoinConfirmation> | null = null;
      if (endSend) {
        try {
          reservation = reserveJoinConfirmation(taskId, email, task.userId ? String(task.userId) : `no-owner:${taskId}`);
        } catch (reserveError) {
          endSend(); // the place in the mail queue must not be lost if the limiter itself fails
          throw reserveError;
        }
      }
      if (!endSend) {
        // The outgoing mail queue already holds as many confirmations as one burst may take: say so, nothing was reserved.
        return res.status(429).json({ message: 'This form is getting a lot of sign-ups right now. Please try again in a little while.' });
      }
      if (!reservation || !reservation.ok) {
        endSend();
        // A limit on this one address answers like any sign-up, so the limit itself does not reveal who is subscribed; a limit on the whole
        // form says to try later, so nobody waits for mail that was never sent. (/status and /unsubscribe already tell anyone who knows a task id
        // and an address whether it is subscribed, so this is no new exposure.)
        if (reservation && reservation.visible) {
          return res.status(429).json({ message: 'This form is getting a lot of sign-ups right now. Please try again in a little while.' });
        }
      } else {
        // If the email could not be sent, give the person's slot back so they can try again straight away.
        emailService.sendSubscriberConfirmationEmail(email, taskId, confirmUrl)
          .then((sent) => {
            if (!sent) {
              reservation.release();
              // The person was told to check their email: say in the log that nothing went out, so an owner whose sign-ups vanish can be found.
              console.warn(JSON.stringify({ event: 'subscriber_join_confirmation_not_sent', taskId }));
            }
          })
          .catch((emailError) => {
            reservation.release();
            console.error('Failed to send subscription confirmation email:', emailError?.statusCode || emailError?.name || 'error');
          })
          .finally(endSend);
      }
    }

    res.status(202).json({ message: 'Check your email to confirm your subscription.' });
  } catch (error: any) {
    console.error('Error handling subscriber join:', error);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// Resubscribe subscriber (admin only - requires authentication)
router.post('/:taskId/subscribers/:email/resubscribe', authenticateToken, async (req, res) => {
  try {
    const { taskId, email } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Check if subscriber exists
    const subscriber = await subscriberDb.getTaskSubscriberByEmail(taskId, email);
    
    if (!subscriber) {
      return res.status(404).json({ message: 'Subscriber not found for this task' });
    }

    await subscriberDb.resubscribe(taskId, email);
    res.json({ message: 'Successfully resubscribed' });
  } catch (error: any) {
    console.error('Error resubscribing:', error);
    res.status(500).json({ message: error.message });
  }
});

// All other task routes require authentication
router.use(authenticateToken);

router.post('/', createTask);
router.get('/', getTasks);
router.get('/:id', getTask);
router.get('/:id/executions', getTaskExecutions);
router.get('/:id/executions/:executionId', getTaskExecution);
router.get('/:id/executions/:executionId/share', generateShareToken);
router.post('/:id/executions/:executionId/email', sendExecutionEmail);
router.put('/:id', updateTask);
router.put('/:id/email-sender', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id: taskId } = req.params;
    const { emailSender, fromName } = req.body;
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'User not authenticated' });
    }

    // Validate email sender format if provided
    if (emailSender && !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(emailSender)) {
      return res.status(400).json({ message: 'Invalid email sender format' });
    }

    // Check if task exists and user owns it
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    if (task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // ENG-3401: a sender address must be on one of this account's own sending domains (clearing it is always allowed).
    if (emailSender) {
      const problem = await senderAddressProblem(userId, emailSender, fromName);
      if (problem) return res.status(403).json({ code: SENDER_NOT_ALLOWED_CODE, message: problem.replace(/^Not sent: /, 'Not saved: ') });
    }

    // Update the task's email sender and from name
    await taskDb.updateTask(taskId, { emailSender, fromName });
    
    res.json({ message: 'Email sender updated successfully', emailSender, fromName });
  } catch (error) {
    console.error('Error updating email sender:', error);
    res.status(500).json({ message: 'Error updating email sender' });
  }
});

// Check if user has email domain configured
router.get('/:id/email-domain-status', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id: taskId } = req.params;
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'User not authenticated' });
    }

    // Check if task exists and user owns it
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    if (task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get user's email domain
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const hasEmailDomain = !!(user.emailDomain && user.emailDomain.trim() !== '');
    
    res.json({ 
      hasEmailDomain,
      emailDomain: user.emailDomain || null
    });
  } catch (error) {
    console.error('Error checking email domain status:', error);
    res.status(500).json({ message: 'Error checking email domain status' });
  }
});

router.delete('/:id', deleteTask);
// Starting a browser run spends on AgentWeb's account (a scheduled run does not come through here).
router.post('/:id/execute', requireUsageAdmission, executeTask);
router.put('/:id/executions/:executionId', updateTaskExecution);
router.put('/:id/executions/:executionId/interactions/:interactionId', respondToInteraction);

// Upload file directly to latest execution
router.post('/:id/upload-file', upload.single('file'), uploadFileToExecution);

// Create revision execution. Not usage-gated: the agent engine posts here after a run to reformat its report for email, with a
// token the backend cannot tell from the owner's own, and refusing it would mail subscribers the unformatted report.
router.post('/:id/executions/revision', authenticateToken, createRevisionExecution);

// Update existing report
router.post('/executions/update-report', authenticateToken, updateReport);

// Placid Editor SDK token
router.get('/:id/placid/editor-token', authenticateToken, getPlacidEditorToken);

// Generate image from a template (after editor save/test), add to execution
router.post('/:id/executions/:executionId/generate-from-template', authenticateToken, generateFromTemplateToExecution);

// List Placid templates (for selection)
router.get('/:id/placid/templates', authenticateToken, listPlacidTemplates);

// Kill execution
router.put('/:taskId/executions/:executionId/kill', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId, executionId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    if (task.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this execution' });
    }

    const execution = await taskDb.getTaskExecutionById(executionId);
    // The execution must belong to this task (owner checked above); a foreign one answers like a missing one.
    if (!execution || execution.taskId !== taskId) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    if (execution.status.toLowerCase() !== 'running') {
      return res.status(400).json({ message: 'Execution is not in a running state and cannot be killed.' });
    }

    const updatedExecution = await taskDb.killTaskExecution(executionId);
    res.json(updatedExecution);
  } catch (error) {
    console.error('Error killing execution:', error);
    res.status(500).json({ message: 'Error killing execution' });
  }
});

// Get a task's subscribers (login required; the task's owner or an admin only, see ENG-2990)
router.get('/:taskId/subscribers', async (req, res) => {
  try {
    const { taskId } = req.params;
    // ENG-2990: needs a login (router level) but also used to hand any signed-in user the full subscriber records (emails, imported fields,
    // email history) of any task. The task's owner or an admin only, like the other subscriber routes.
    const access = await checkTaskSubscriberAccess((req as unknown as AuthenticatedRequest).user?.userId, taskId);
    if (!access.ok) {
      return res.status(access.status).json({ message: access.message });
    }
    const subscribers = await subscriberDb.getTaskSubscribers(taskId);
    res.json(subscribers);
  } catch (error: any) {
    console.error('Error getting task subscribers:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get all task subscribers including unsubscribed (admin only - requires authentication)
router.get('/:taskId/subscribers/all', authenticateToken, async (req, res) => {
  try {
    const { taskId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const subscribers = await subscriberDb.getAllTaskSubscribers(taskId);
    console.log(`Admin endpoint: Found ${subscribers?.length || 0} subscribers for task ${taskId}`);
    res.json(subscribers);
  } catch (error: any) {
    console.error('Error getting all subscribers:', error);
    res.status(500).json({ message: error.message });
  }
});

// Add email history to subscriber
router.post('/:taskId/subscribers/:email/email-history', authenticateToken, async (req, res) => {
  try {
    const { taskId, email } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;
    const { subject, taskExecutionId, htmlContentUrl, senderType, emailId } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!subject) {
      return res.status(400).json({ message: 'Subject is required' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Add email history
    const sentAt = new Date().toISOString();
    const emailHistory = {
      sentAt: sentAt,
      subject,
      status: 'sent' as const,
      taskExecutionId,
      htmlContentUrl,
      senderType: senderType || 'SMTP',
      emailId: emailId || undefined
    };

    const updatedSubscriber = await subscriberDb.addEmailHistory(taskId, email, emailHistory);
    
    if (!updatedSubscriber) {
      return res.status(404).json({ message: 'Subscriber not found' });
    }

    res.json(updatedSubscriber);
  } catch (error: any) {
    console.error('Error adding email history:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update email status
router.put('/:taskId/subscribers/:email/email-history/:emailId', authenticateToken, async (req, res) => {
  try {
    const { taskId, email, emailId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;
    const { status } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!status || !['delivered', 'opened', 'clicked', 'bounced', 'failed'].includes(status)) {
      return res.status(400).json({ message: 'Valid status is required' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Update email status
    const updatedSubscriber = await subscriberDb.updateEmailStatus(taskId, email, emailId, status);
    
    if (!updatedSubscriber) {
      return res.status(404).json({ message: 'Subscriber or email not found' });
    }

    res.json(updatedSubscriber);
  } catch (error: any) {
    console.error('Error updating email status:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update subscriber details
router.put('/:taskId/subscribers/:email', authenticateToken, async (req, res) => {
  try {
    const { taskId, email } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;
    const { customFields } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Update subscriber custom fields only
    const updatedSubscriber = await subscriberDb.updateSubscriberCustomFields(
      taskId, 
      email, 
      customFields || {}
    );
    
    if (!updatedSubscriber) {
      return res.status(404).json({ message: 'Subscriber not found' });
    }

    res.json(updatedSubscriber);
  } catch (error: any) {
    console.error('Error updating subscriber:', error);
    res.status(500).json({ message: error.message });
  }
});

// Batch upload subscribers from CSV
router.post('/:taskId/subscribers/batch', authenticateToken, async (req, res) => {
  try {
    const { taskId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;
    const { subscribers } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!subscribers || !Array.isArray(subscribers)) {
      return res.status(400).json({ message: 'Subscribers array is required' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Process batch upload
    const results = await subscriberDb.batchAddSubscribers(taskId, subscribers);
    forgetSubscriberLookup(taskId);
    
    res.json({
      successCount: results.successCount,
      errorCount: results.errorCount,
      errors: results.errors
    });
  } catch (error: any) {
    console.error('Error batch uploading subscribers:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get email events for a subscriber
router.get('/:taskId/subscribers/:email/email-events', authenticateToken, async (req, res) => {
  try {
    const { taskId, email } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get subscriber details to access email history
    const subscriber = await subscriberDb.getTaskSubscriberByEmail(taskId, email);
    
    if (!subscriber || !subscriber.emailHistory) {
      return res.json({
        email,
        events: [],
        count: 0
      });
    }

    // Import emailEventsDb here to avoid circular dependency
    const { emailEventsDb } = await import('../services/emailEventsDb');
    
    // Collect all Resend email IDs from email history
    const resendEmailIds = subscriber.emailHistory
      .filter((emailHistory: any) => 
        emailHistory.senderType === 'resend' && emailHistory.emailId
      )
      .map((emailHistory: any) => emailHistory.emailId);

    // Fetch events for each Resend email ID
    const allEvents = [];
    for (const emailId of resendEmailIds) {
      const events = await emailEventsDb.getEventsByEmailId(emailId);
      allEvents.push(...events);
    }

    // Sort events by creation time (newest first)
    allEvents.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    
    res.json({
      email,
      events: allEvents,
      count: allEvents.length
    });
  } catch (error: any) {
    console.error('Error fetching subscriber email events:', error);
    res.status(500).json({ message: 'Failed to fetch subscriber email events' });
  }
});

// Get email metrics for all subscribers in a task
router.get('/:taskId/subscribers/metrics', authenticateToken, async (req, res) => {
  try {
    const { taskId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Use the common service to get metrics
    const { TaskSubscriberMetricsService } = await import('../services/taskSubscriberMetricsService');
    const metrics = await TaskSubscriberMetricsService.getTaskSubscriberMetrics(taskId, userId);
    
    res.json(metrics);
  } catch (error: any) {
    console.error('Error fetching subscriber metrics:', error);
    if (error.message === 'Task not found') {
      return res.status(404).json({ message: 'Task not found' });
    }
    if (error.message === 'User not found') {
      return res.status(401).json({ message: 'User not found' });
    }
    if (error.message === 'Access denied') {
      return res.status(403).json({ message: 'Access denied' });
    }
    res.status(500).json({ message: 'Failed to fetch subscriber metrics' });
  }
});

// Add subscriber to task (requires authentication - for customer-portal)
router.post('/:taskId/subscribers', authenticateToken, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { email } = req.body;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }

    // Get task to verify ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task belongs to user or user is admin
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const subscriber = await subscriberDb.addSubscriber(taskId, email);
    forgetSubscriberLookup(taskId);
    res.status(201).json(subscriber);
  } catch (error: any) {
    console.error('Error adding subscriber:', error);
    if (error.message.includes('already subscribed') || error.message.includes('already in the subscriber list')) {
      res.status(409).json({ message: error.message });
    } else {
      res.status(500).json({ message: error.message });
    }
  }
});

// Remove subscriber from task
router.delete('/:taskId/subscribers/:email', async (req, res) => {
  try {
    const { taskId, email } = req.params;
    // ENG-2989: same permission as adding a subscriber (the task's owner or an admin). This used to need only a login.
    const access = await checkTaskSubscriberAccess((req as unknown as AuthenticatedRequest).user?.userId, taskId);
    if (!access.ok) {
      return res.status(access.status).json({ message: access.message });
    }

    await subscriberDb.removeSubscriber(taskId, email);
    forgetSubscriberLookup(taskId);
    res.status(204).send();
  } catch (error: any) {
    console.error('Error removing subscriber:', error);
    res.status(500).json({ message: error.message });
  }
});

// Upload attachment
router.post('/:taskId/attachments', upload.single('file'), (async (req, res) => {
  try {
    const { taskId } = req.params;
    const file = (req as FileRequest).file;

    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Check if user has access to task
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    if (task.userId !== (req as AuthenticatedRequest).user.userId) {
      return res.status(403).json({ error: 'Not authorized to modify this task' });
    }

    const attachment = await taskDb.addAttachment(taskId, file);
    res.json(attachment);
  } catch (error) {
    console.error('Error uploading attachment:', error);
    res.status(500).json({ error: 'Failed to upload attachment' });
  }
}) as ExpressRequestHandler);

// Delete attachment
router.delete('/:taskId/attachments/:key', authenticateToken, (async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { taskId, key } = req.params;

    // Check if user has access to task
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    if (task.userId !== req.user.userId) {
      return res.status(403).json({ error: 'Not authorized to modify this task' });
    }

    // ENG-2986: only an attachment listed on THIS task may be deleted. The key used to go straight to S3, so an owner of any task could
    // delete another account's object in the same bucket by naming its key.
    const attachments: any[] = Array.isArray((task as any).attachments) ? (task as any).attachments : [];
    if (!attachments.some((a: any) => typeof a?.key === 'string' && a.key === key)) {
      return res.status(404).json({ error: 'Attachment not found on this task' });
    }

    await taskDb.deleteAttachment(taskId, key);
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting attachment:', error);
    res.status(500).json({ error: 'Failed to delete attachment' });
  }
}) as unknown as RequestHandler);

// Change task owner
router.put('/:id/owner', isAdmin, async (req: Request, res: Response) => {
  try {
    const { newOwnerEmail } = req.body;
    const taskId = req.params.id;
    const currentUserId = (req as AuthenticatedRequest).user?.userId;

    if (!newOwnerEmail) {
      return res.status(400).json({ message: 'New owner email is required' });
    }

    // Get the task
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Get the new owner
    const newOwner = await userDb.getUserByEmail(newOwnerEmail);
    if (!newOwner) {
      return res.status(404).json({ message: 'New owner not found' });
    }

    // Get the current owner
    const currentOwner = await userDb.getUserById(task.userId);
    if (!currentOwner) {
      return res.status(404).json({ message: 'Current owner not found' });
    }

    // Check if new owner is the same as current owner
    if (currentOwner.email === newOwnerEmail) {
      return res.status(400).json({ message: 'Cannot change ownership to the same owner' });
    }

    // Get the admin who made the change
    const adminUser = await userDb.getUserById(currentUserId);
    if (!adminUser) {
      return res.status(404).json({ message: 'Admin user not found' });
    }

    // Update task owner and all associated executions
    await taskDb.updateTaskOwner(taskId, newOwner.userId);
    await taskDb.updateTaskExecutionOwnership(taskId, newOwner.userId);

    // Send email notifications
    const siteDomain = process.env.CUSTOMER_FRONTEND_URL || 'http://localhost:5174';
    
    // Prepare CC list - include old owner and admin if they're different from each other
    const ccList = [currentOwner.email];
    if (adminUser.email !== currentOwner.email) {
      ccList.push(adminUser.email);
    }
    const cc = ccList.join(', ');

    // Send single email to new owner with CCs
    try {
      await emailService.sendTaskOwnershipChangeEmail(
        newOwnerEmail,
        task.name,
        taskId,
        currentOwner.email,
        newOwnerEmail,
        adminUser.email,
        siteDomain,
        cc
      );
    } catch (error) {
      console.error('Failed to send ownership change email:', error);
    }

    res.json({ message: 'Task ownership updated successfully' });
  } catch (error) {
    console.error('Error changing task owner:', error);
    res.status(500).json({ message: 'Error changing task owner' });
  }
});

// Archive execution
router.put('/:taskId/executions/:executionId/archive', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId, executionId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get the task to check ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Check if user is owner or admin
    if (task.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this task' });
    }

    // The execution must belong to this task (owner checked above). A foreign or missing one answers 404 before the write: the update
    // returns the whole row, and on an unknown id it would create one.
    const execution = await taskDb.getTaskExecutionById(executionId);
    if (!execution || execution.taskId !== taskId) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    // Archive the execution
    const updatedExecution = await taskDb.archiveExecution(taskId, executionId);
    res.json(updatedExecution);
  } catch (error) {
    console.error('Error archiving execution:', error);
    res.status(500).json({ message: 'Error archiving execution' });
  }
});

// Unarchive execution
router.put('/:taskId/executions/:executionId/unarchive', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId, executionId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get the task to check ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Check if user is owner or admin
    if (task.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this task' });
    }

    // The execution must belong to this task (owner checked above). A foreign or missing one answers 404 before the write: the update
    // returns the whole row, and on an unknown id it would create one.
    const execution = await taskDb.getTaskExecutionById(executionId);
    if (!execution || execution.taskId !== taskId) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    // Unarchive the execution
    const updatedExecution = await taskDb.unarchiveExecution(taskId, executionId);
    res.json(updatedExecution);
  } catch (error) {
    console.error('Error unarchiving execution:', error);
    res.status(500).json({ message: 'Error unarchiving execution' });
  }
});

// Helper function to check file size
async function getFileSize(bucket: Bucket, filePath: string): Promise<number> {
  const file = bucket.file(filePath);
  const [exists] = await file.exists();
  if (!exists) return 0;
  
  const [metadata] = await file.getMetadata();
  if (!metadata || !metadata.size) {
    return 0;
  }
  return parseInt(String(metadata.size));
}

// ─── KB auth helper ──────────────────────────────────────────────────────────
// Resolves the caller + owner org context once and returns canView/canEdit
// helpers pre-bound to the "knowledgeBase" feature.
async function resolveKbAuthContext(callerId: string, ownerUserId: string) {
  const caller = await userDb.getUserById(callerId);
  let ownerOrgId: string | undefined;
  let org = null;
  if (ownerUserId === callerId) {
    ownerOrgId = caller?.orgId;
    if (caller?.orgId) org = await orgDb.getOrgById(caller.orgId);
  } else {
    const owner = await userDb.getUserById(ownerUserId);
    ownerOrgId = owner?.orgId;
    if (caller?.orgId && ownerOrgId === caller.orgId) {
      org = await orgDb.getOrgById(caller.orgId);
    }
  }
  return {
    caller,
    org,
    ownerOrgId,
    canView: () =>
      canViewItem(
        { userId: ownerUserId },
        { userId: callerId, orgId: caller?.orgId, orgRole: caller?.orgRole },
        org,
        ownerOrgId,
        'knowledgeBase',
      ),
    canEdit: () =>
      canEditItem(
        { userId: ownerUserId },
        { userId: callerId, orgId: caller?.orgId, orgRole: caller?.orgRole },
        org,
        ownerOrgId,
        'knowledgeBase',
      ),
  };
}

// Knowledge Base routes
// Get all knowledge bases for the authenticated user (+ org members when sharing enabled)
router.get('/knowledge-base/all', authenticateToken, async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Always fetch caller's own KB-tasks
    const ownTasks = await taskDb.getTasksWithKnowledgeBase(userId);

    // Check if org sharing is enabled for knowledgeBase
    const caller = await userDb.getUserById(userId);
    let allTasks = [...ownTasks];

    if (caller?.orgId) {
      const org = await orgDb.getOrgById(caller.orgId);
      const kbEnabled = isFeatureEffectivelyEnabled(
        { userId, orgId: caller.orgId, orgRole: caller.orgRole as "owner" | "member" | undefined },
        org,
        "knowledgeBase",
      );
      if (kbEnabled) {
        // Fanout: fetch KB-tasks for each org member (excluding caller)
        const members = await orgDb.getOrgMembers(caller.orgId);
        const otherMemberIds = members
          .map((m: any) => m.userId)
          .filter((uid: string) => uid !== userId);

        const perMember = await Promise.all(
          otherMemberIds.map((uid: string) => taskDb.getTasksWithKnowledgeBase(uid))
        );
        allTasks = [...ownTasks, ...perMember.flat()];
      }
    }

    // Dedupe by taskId
    const seen = new Set<string>();
    const deduped = allTasks.filter((task: any) => {
      if (seen.has(task.taskId)) return false;
      seen.add(task.taskId);
      return true;
    });

    // Map to return only necessary fields; include userId so the frontend can
    // show "Shared by" and correctly target PATCH/DELETE requests.
    const response = deduped.map((task: any) => ({
      taskId: task.taskId,
      userId: task.userId,
      name: task.name,
      knowledgeBaseSize: task.knowledgeBaseSize,
      knowledgeBaseType: task.knowledgeBaseType,
      knowledgeBaseFiles: task.knowledgeBaseFiles || [],
      knowledgeBaseUpdatedAt: task.knowledgeBaseUpdatedAt,
    }));

    res.json(response);
  } catch (error) {
    console.error('Error in knowledge base all GET:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

router.get('/:taskId/knowledge-base', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    const isAdminUser = (req as AuthenticatedRequest).user?.isAdmin;
    if (!isAdminUser) {
      const auth = await resolveKbAuthContext(userId, task.userId);
      if (!auth.canView()) {
        return res.status(403).json({ message: 'Not authorized to access this task' });
      }
    }

    // Include knowledgeBaseFiles in the response
    const knowledgeBaseFiles = (task as any).knowledgeBaseFiles || [];
    
    // If knowledgeBaseType is not set, determine it based on file content
    if (!task.knowledgeBaseType) {
      const storageInstance = await initializeStorage();
      const publicBucket = storageInstance.bucket(BUCKET_NAME);
      const privateBucket = storageInstance.bucket(PRIVATE_BUCKET_NAME);
      const filePath = `tasks/${taskId}/knowledge-base.txt`;

      const publicSize = await getFileSize(publicBucket, filePath);
      const privateSize = await getFileSize(privateBucket, filePath);

      // Set type based on file content
      const type = publicSize > 0 ? 'public' : 'private';
      const size = type === 'public' ? publicSize : privateSize;

      await taskDb.updateTask(taskId, { 
        knowledgeBaseType: type,
        knowledgeBaseSize: size
      });
      task.knowledgeBaseType = type;
    }

    // Use the appropriate bucket based on knowledgeBaseType
    const storageInstance = await initializeStorage();
    const bucket = storageInstance.bucket(task.knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
    const filePath = `tasks/${taskId}/knowledge-base.txt`;
    const file = bucket.file(filePath);

    // Check if file exists
    const [exists] = await file.exists();
    let contentStr = '';
    let signedUrl = '';
    let size = 0;
    if (exists) {
      // If file exists, get its content and size
      const [content] = await file.download();
      contentStr = content.toString();
      size = await getFileSize(bucket, filePath);
      
      // Generate signed URL
      const [url] = await file.getSignedUrl({
        action: 'read',
        expires: '03-01-2500' // Far future expiration
      });
      signedUrl = url;
    }
    // Update size if it doesn't match
    if (size !== task.knowledgeBaseSize) {
      await taskDb.updateTask(taskId, { 
        knowledgeBaseSize: size,
        knowledgeBaseUpdatedAt: new Date().toISOString()
      });
    }
    
    res.json({ 
      content: contentStr, 
      url: task.knowledgeBase || signedUrl,
      knowledgeBaseFiles: knowledgeBaseFiles,
      knowledgeBaseUpdatedAt: task.knowledgeBaseUpdatedAt
    });
  } catch (error) {
    console.error('Error in knowledge base GET:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

router.put('/:taskId/knowledge-base', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId } = req.params;
    const { content } = req.body;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Allow empty content
    const contentToSave = content || '';

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    const isAdminUser = (req as AuthenticatedRequest).user?.isAdmin;
    if (!isAdminUser) {
      const auth = await resolveKbAuthContext(userId, task.userId);
      if (!auth.canEdit()) {
        return res.status(403).json({ message: 'Not authorized to modify this task' });
      }
    }

    // Set knowledgeBaseType to 'private' if not defined
    const knowledgeBaseType = task.knowledgeBaseType || 'private';
    if (!task.knowledgeBaseType) {
      await taskDb.updateTask(taskId, { knowledgeBaseType: 'private' });
    }

    // Use the appropriate bucket based on knowledgeBaseType
    const storageInstance = await initializeStorage();
    const bucket = storageInstance.bucket(knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
    const filePath = `tasks/${taskId}/knowledge-base.txt`;
    const file = bucket.file(filePath);

    // Save content to bucket
    await file.save(contentToSave, {
      contentType: 'text/plain',
      metadata: {
        taskId,
        userId,
        updatedAt: new Date().toISOString()
      }
    });

    // Get the public URL
    const [url] = await file.getSignedUrl({
      action: 'read',
      expires: '03-01-2500' // Far future expiration
    });
    
    // Update task with the new knowledge base size
    await taskDb.updateTask(taskId, { 
      knowledgeBaseSize: Buffer.byteLength(contentToSave, 'utf8'),
      knowledgeBase: url,
      knowledgeBaseUpdatedAt: new Date().toISOString()
    });
    
    res.json({ 
      content: contentToSave, 
      url: task.knowledgeBase || url,
      knowledgeBaseUpdatedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error in knowledge base PUT:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

/** Largest result file read into a knowledge-base update, and the time allowed for it (ENG-2840; it had no limits). */
const KB_UPDATE_RESULT_FILE_MAX_BYTES = 5 * 1024 * 1024;
const KB_UPDATE_RESULT_FILE_TIMEOUT_MS = 15_000;

// Update knowledge base from execution
// NOTE: This is a machine-to-machine endpoint called by the agent engine after an
// execution completes. It uses owner-only (or admin) access intentionally —
// org editors should not be able to trigger automated KB rewrites on foreign tasks.
router.post('/:taskId/executions/:executionId/update-knowledge-base', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId, executionId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!taskId || !executionId) {
      return res.status(400).json({ message: 'Task ID and Execution ID are required' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    if (task.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this task' });
    }

    const execution = await taskDb.getTaskExecutionById(executionId);
    // The execution must belong to this task (owner checked above). Ids are timestamps, so a foreign one answers exactly like a missing
    // one, before any read, model call or write.
    if (!execution || execution.taskId !== taskId) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    // Determine which bucket to use based on knowledgeBaseType
    let bucketType = task.knowledgeBaseType;
    const storageInstance = await initializeStorage();
    const bucket = storageInstance.bucket(bucketType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
    const filePath = `tasks/${taskId}/knowledge-base.txt`;
    const file = bucket.file(filePath);
    const [exists] = await file.exists();
    
    let currentContent = '';
    if (exists) {
      const [content] = await file.download();
      currentContent = content.toString();
    }

    // Download and process result files
    let resultFilesContent = '';
    if (execution.result_files && execution.result_files.length > 0) {
      const textFiles = execution.result_files.filter((file: ResultFile) => 
        file.filename.endsWith('.html') || 
        file.filename.endsWith('.txt') || 
        file.filename.endsWith('.md')
      );

      for (const file of textFiles) {
        try {
          // Through the SSRF-guarded fetch, bounded in size and time (it was a plain axios.get with no limits).
          const text = await fetchCallerUrlText(file.url, {
            tool: 'task_kb_update',
            userId,
            maxBytes: KB_UPDATE_RESULT_FILE_MAX_BYTES,
            timeoutMs: KB_UPDATE_RESULT_FILE_TIMEOUT_MS,
          });
          resultFilesContent += `\n\nContent from ${file.filename}:\n${text}`;
        } catch (error: any) {
          console.error(`Error downloading file ${file.filename}:`, String(error?.message ?? error).slice(0, 200));
        }
      }
    }

    // Use OpenAI to analyze the execution and suggest knowledge base updates
    const prompt = `Analyze the following task execution and suggest updates to the knowledge base. 
    Current knowledge base content:
    ${currentContent}
    
    Task execution details:
    Task: ${task.name}
    Prompt: ${task.prompt}
    Result: ${execution.result}
    Error: ${execution.error || 'None'}
    ${resultFilesContent ? `\nResult Files Content:${resultFilesContent}` : ''}
    
    Based on the above information, provide ONLY the updated markdown content for the knowledge base. Do not include any explanations, notes, or additional text. Output only the markdown content that should replace the current knowledge base content.`;

    const completion = await agentModeService.callLLM(
      process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5.5',
      [{ role: 'user', content: prompt }],
      {
      temperature: 0.4,
        max_completion_tokens: 32768,
        usageContext: { userId, feature: 'task_kb_update' },
        taskClass: 'scheduled_background',
      },
    );

    const updatedContent = completion.choices[0].message.content || '';

    // Calculate knowledge base size in bytes
    const knowledgeBaseSize = Buffer.byteLength(updatedContent, 'utf8');

    // Save the updated content
    await file.save(updatedContent, {
      contentType: 'text/plain',
      metadata: {
        taskId,
        userId,
        updatedAt: new Date().toISOString(),
        sourceExecutionId: executionId
      }
    });

    // Get the public URL
    const [url] = await file.getSignedUrl({
      action: 'read',
      expires: '03-01-2500'
    });

    // Update the task with knowledge base size, type, and URL
    await taskDb.updateTask(taskId, {
      knowledgeBaseSize,
      knowledgeBase: url,
      knowledgeBaseUpdatedAt: new Date().toISOString()
    });

    // Update the execution record with knowledge base update info
    await taskDb.updateTaskExecution(executionId, {
      knowledge_base_updated_at: new Date().toISOString()
    });

    res.json({ 
      content: updatedContent,
      url,
      message: 'Knowledge base updated successfully',
      size: knowledgeBaseSize
    });
  } catch (error) {
    console.error('Error updating knowledge base from execution:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Upload files to knowledge base endpoint
router.post('/:taskId/knowledge-base/files', authenticateToken, upload.array('files', 100), async (req: Request, res: Response) => {
  try {
    const { taskId } = req.params;
    const files = (req as FileRequest & { files?: Express.Multer.File[] }).files || [];
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!files || files.length === 0) {
      return res.status(400).json({ message: 'No files uploaded' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    const isAdminUserFiles = (req as AuthenticatedRequest).user?.isAdmin;
    if (!isAdminUserFiles) {
      const auth = await resolveKbAuthContext(userId, task.userId);
      if (!auth.canEdit()) {
        return res.status(403).json({ message: 'Not authorized to modify this task' });
      }
    }

    // File processor functions are imported at the top

    // Set knowledgeBaseType to 'private' if not defined
    const knowledgeBaseType = task.knowledgeBaseType || 'private';
    if (!task.knowledgeBaseType) {
      await taskDb.updateTask(taskId, { knowledgeBaseType: 'private' });
    }

    // Use the appropriate bucket based on knowledgeBaseType
    const storageInstance = await initializeStorage();
    const bucket = storageInstance.bucket(knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);

    // Get existing knowledge base files
    const currentKnowledgeBaseFiles = (task as any).knowledgeBaseFiles || [];

    // Process each uploaded file
    const uploadedFiles: Array<{ filename: string; size: number; url: string; key: string; uploadedAt: string }> = [];

    for (const file of files) {
      const isMediaFile =
        file.mimetype?.startsWith('image/') ||
        file.mimetype?.startsWith('video/');

      // Validate file type
      if (!isSupportedFileType(file.originalname, file.mimetype)) {
        return res.status(400).json({ 
          message: `Unsupported file type: ${file.originalname}. Supported document types: TXT, PDF, HTML, DOCX, PPTX, XLSX, XLSM, CSV. Image types: JPG, JPEG, PNG, GIF, WEBP, BMP, SVG. Video types: MP4, MOV, WEBM, OGG, M4V, AVI.`
        });
      }

      // Validate file size (matches multer limit and frontend MAX_FILE_SIZE)
      if (file.size > MAX_FILE_SIZE) {
        return res.status(400).json({ 
          message: `File ${file.originalname} exceeds maximum size of ${MAX_FILE_SIZE / (1024 * 1024)}MB` 
        });
      }

      try {
        if (isMediaFile) {
          const uploadResult = await uploadFileToS3(
            file.buffer,
            file.originalname,
            userId,
            file.mimetype || getContentType(file.originalname, file.mimetype)
          );

          if (!uploadResult.success || !uploadResult.url || !uploadResult.key) {
            return res.status(400).json({ 
              message: `Failed to upload file ${file.originalname}: ${uploadResult.error || 'Unknown error'}` 
            });
          }

          uploadedFiles.push({
            filename: file.originalname,
            size: file.size,
            url: uploadResult.url,
            key: `${S3_KEY_PREFIX}${uploadResult.key}`,
            uploadedAt: new Date().toISOString()
          });
          continue;
        }

        // Store the file in GCS
        const timestamp = Date.now();
        const sanitizedFilename = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        const filePath = `tasks/${taskId}/knowledge-base-files/${timestamp}_${sanitizedFilename}`;
        const gcsFile = bucket.file(filePath);
        
        const buffer = Buffer.from(file.buffer);
        await gcsFile.save(buffer, {
          contentType: getContentType(file.originalname, file.mimetype),
          metadata: {
            taskId,
            userId,
            originalName: file.originalname,
            uploadedAt: new Date().toISOString()
          }
        });

        // Get signed URL for the file
        const [url] = await gcsFile.getSignedUrl({
          action: 'read',
          expires: '03-01-2500' // Far future expiration
        });

        uploadedFiles.push({
          filename: file.originalname,
          size: file.size,
          url,
          key: filePath,
          uploadedAt: new Date().toISOString()
        });
      } catch (error: any) {
        console.error(`Error uploading file ${file.originalname}:`, error);
        return res.status(400).json({ 
          message: `Failed to upload file ${file.originalname}: ${error.message}` 
        });
      }
    }

    // Update task with new knowledge base files
    const updatedKnowledgeBaseFiles = [...currentKnowledgeBaseFiles, ...uploadedFiles];
    
    console.log('Uploading files:', {
      taskId,
      currentFiles: currentKnowledgeBaseFiles.length,
      newFiles: uploadedFiles.length,
      totalFiles: updatedKnowledgeBaseFiles.length,
      filesArray: JSON.stringify(updatedKnowledgeBaseFiles)
    });
    
    await taskDb.updateTask(taskId, {
      knowledgeBaseFiles: updatedKnowledgeBaseFiles,
      knowledgeBaseUpdatedAt: new Date().toISOString()
    });

    // Verify the update by fetching the task again
    const updatedTask = await taskDb.getTaskById(taskId);
    const savedFiles = (updatedTask as any)?.knowledgeBaseFiles || [];
    
    console.log('After update, retrieved task:', {
      taskId,
      savedFilesCount: savedFiles.length,
      savedFiles: JSON.stringify(savedFiles)
    });

    res.json({
      message: `Successfully uploaded ${uploadedFiles.length} file(s)`,
      files: uploadedFiles,
      knowledgeBaseFiles: savedFiles.length > 0 ? savedFiles : updatedKnowledgeBaseFiles,
      knowledgeBaseUpdatedAt: new Date().toISOString()
    });
  } catch (error: any) {
    console.error('Error uploading files to knowledge base:', error);
    res.status(500).json({ 
      message: 'Internal server error',
      error: error.message 
    });
  }
});

// Delete knowledge base file endpoint
router.delete('/:taskId/knowledge-base/files/:fileKey', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId, fileKey } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    const isAdminUserFileDelete = (req as AuthenticatedRequest).user?.isAdmin;
    if (!isAdminUserFileDelete) {
      const auth = await resolveKbAuthContext(userId, task.userId);
      if (!auth.canEdit()) {
        return res.status(403).json({ message: 'Not authorized to modify this task' });
      }
    }

    // ENG-2986: only a file that is listed on THIS task may be deleted. The key used to come straight from the URL, so anyone who could
    // edit their own task could delete any object in the bucket (another account's file) by naming its key. Express has already decoded
    // the param once; older clients also sent it double-encoded, so both forms are matched against the listed keys, and the LISTED key
    // is what reaches storage (never the URL text).
    const listedFiles: any[] = Array.isArray((task as any).knowledgeBaseFiles) ? (task as any).knowledgeBaseFiles : [];
    let secondDecode: string | undefined;
    try { secondDecode = decodeURIComponent(fileKey); } catch { secondDecode = undefined; }
    const listed = listedFiles.find((f: any) => typeof f?.key === 'string' && f.key === fileKey)
      ?? (secondDecode !== undefined ? listedFiles.find((f: any) => typeof f?.key === 'string' && f.key === secondDecode) : undefined);
    if (!listed) {
      return res.status(404).json({ message: 'File not found in this knowledge base' });
    }
    const decodedKey: string = listed.key;
    if (decodedKey.startsWith(S3_KEY_PREFIX)) {
      try {
        await s3
          .deleteObject({
            Bucket: process.env.AWS_S3_BUCKET || 'agentweb-user-files',
            Key: decodedKey.slice(S3_KEY_PREFIX.length),
          })
          .promise();
      } catch (s3Error) {
        console.warn('Failed to delete from S3:', s3Error);
      }

      const currentFiles = (task as any).knowledgeBaseFiles || [];
      const updatedFiles = currentFiles.filter((f: any) => f.key !== decodedKey);

      await taskDb.updateTask(taskId, {
        knowledgeBaseFiles: updatedFiles,
        knowledgeBaseUpdatedAt: new Date().toISOString()
      });

      return res.json({ 
        message: 'File deleted successfully',
        knowledgeBaseFiles: updatedFiles
      });
    }

    // Delete file from GCS
    const storageInstance = await initializeStorage();
    const bucket = storageInstance.bucket(task.knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
    const file = bucket.file(decodedKey);
    
    const [exists] = await file.exists();
    if (exists) {
      await file.delete();
    }

    // Update task to remove the file from knowledgeBaseFiles
    const currentFiles = (task as any).knowledgeBaseFiles || [];
    const updatedFiles = currentFiles.filter((f: any) => f.key !== decodedKey);
    
    await taskDb.updateTask(taskId, {
      knowledgeBaseFiles: updatedFiles,
      knowledgeBaseUpdatedAt: new Date().toISOString()
    });

    res.json({ 
      message: 'File deleted successfully',
      knowledgeBaseFiles: updatedFiles
    });
  } catch (error) {
    console.error('Error deleting knowledge base file:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Delete knowledge base endpoint (clear entire KB content)
// Access: owner OR org admin (orgRole==="owner") only. Editors CANNOT wipe a foreign KB.
router.delete('/:taskId/knowledge-base', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { taskId } = req.params;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    const isAdminUser = (req as AuthenticatedRequest).user?.isAdmin;
    if (!isAdminUser) {
      // Only the task owner or an org admin (orgRole==="owner") may clear the KB.
      // Editors can upload/edit files but cannot wipe the entire KB.
      if (task.userId !== userId) {
        const auth = await resolveKbAuthContext(userId, task.userId);
        const callerOrgRole = auth.caller?.orgRole;
        if (!auth.canView() || callerOrgRole !== 'owner') {
          return res.status(403).json({ message: 'Not authorized to modify this task' });
        }
      }
    }

    if (!task.knowledgeBaseType) {
      return res.status(400).json({ message: 'Knowledge base does not exist for this task' });
    }

    // Delete file from GCS bucket
    const storageInstance = await initializeStorage();
    const bucket = storageInstance.bucket(task.knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
    const filePath = `tasks/${taskId}/knowledge-base.txt`;
    const file = bucket.file(filePath);
    
    // Check if file exists and delete it
    const [exists] = await file.exists();
    if (exists) {
      await file.delete();
    }

    // Update task to remove knowledge base information
    await taskDb.updateTask(taskId, {
      knowledgeBaseSize: 0,
      knowledgeBase: undefined,
      knowledgeBaseType: undefined,
      knowledgeBaseUpdatedAt: undefined
    });

    res.json({ message: 'Knowledge base deleted successfully' });
  } catch (error) {
    console.error('Error deleting knowledge base:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Add the knowledge base type toggle endpoint
router.put('/:id/knowledge-base-type', authenticateToken, async (req: Request, res: Response) => {
  const taskId = req.params.id;
  const { knowledgeBaseType } = req.body;
  const userId = (req as AuthenticatedRequest).user?.userId;

  if (!userId) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  if (!knowledgeBaseType || !['public', 'private'].includes(knowledgeBaseType)) {
    return res.status(400).json({ message: 'Invalid knowledge base type' });
  }

  try {
    // Get the task to check ownership
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Check if user owns the task (or is an org editor / admin)
    const isAdminUserKbType = (req as AuthenticatedRequest).user?.isAdmin;
    if (!isAdminUserKbType) {
      const auth = await resolveKbAuthContext(userId, task.userId);
      if (!auth.canEdit()) {
        return res.status(403).json({ message: 'Not authorized to modify this task' });
      }
    }

    // Only move files if type is actually changing
    if (task.knowledgeBaseType !== knowledgeBaseType) {
      const storageInstance = await initializeStorage();
      const currentBucket = storageInstance.bucket(task.knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
      const newBucket = storageInstance.bucket(knowledgeBaseType === 'public' ? BUCKET_NAME : PRIVATE_BUCKET_NAME);
      
      // Move knowledge base text file
      const filePath = `tasks/${taskId}/knowledge-base.txt`;
      const currentFile = currentBucket.file(filePath);
      const newFile = newBucket.file(filePath);
      
      // Get existing knowledge base files
      const knowledgeBaseFiles = (task as any).knowledgeBaseFiles || [];
      const updatedFiles: Array<{ filename: string; size: number; url: string; key: string; uploadedAt: string }> = [];
      
      // Move all knowledge base files to the new bucket
      for (const fileInfo of knowledgeBaseFiles) {
        try {
          const oldFileKey = fileInfo.key;
          if (typeof oldFileKey !== 'string' || oldFileKey.startsWith(S3_KEY_PREFIX)) {
            updatedFiles.push(fileInfo);
            continue;
          }
          const oldFile = currentBucket.file(oldFileKey);
          const [fileExists] = await oldFile.exists();
          
          if (fileExists) {
            // Download file from old bucket
            const [fileContent] = await oldFile.download();
            
            // Get file metadata to preserve content type
            const [metadata] = await oldFile.getMetadata();
            const contentType = metadata.contentType || 'application/octet-stream';
            
            // Upload to new bucket (same path)
            const newFileObj = newBucket.file(oldFileKey);
            await newFileObj.save(fileContent, {
              contentType: contentType,
              metadata: {
                ...metadata.metadata,
                taskId,
                userId,
                movedAt: new Date().toISOString(),
                sourceBucket: task.knowledgeBaseType
              }
            });
            
            // Get new signed URL
            const [newUrl] = await newFileObj.getSignedUrl({
              action: 'read',
              expires: '03-01-2500'
            });
            
            // Delete old file
            await oldFile.delete();
            
            // Update file info with new URL
            updatedFiles.push({
              ...fileInfo,
              url: newUrl
            });
          } else {
            // File doesn't exist in old bucket, keep as is (might have been deleted)
            updatedFiles.push(fileInfo);
          }
        } catch (error: any) {
          console.error(`Error moving file ${fileInfo.filename}:`, error);
          // Keep the old file info if move fails
          updatedFiles.push(fileInfo);
        }
      }
      
      // Check if knowledge base text file exists
      const [exists] = await currentFile.exists();
      if (exists) {
        // Download current content
        const [content] = await currentFile.download();
        // Upload to new bucket
        await newFile.save(content, {
          contentType: 'text/plain',
          metadata: {
            taskId,
            userId,
            updatedAt: new Date().toISOString(),
            sourceBucket: task.knowledgeBaseType
          }
        });
        // Get the new URL
        const [url] = await newFile.getSignedUrl({
          action: 'read',
          expires: '03-01-2500'
        });
        // Update task with new bucket type, URL, and moved files
        await taskDb.updateTask(taskId, {
          knowledgeBaseType,
          knowledgeBase: url,
          knowledgeBaseFiles: updatedFiles,
          knowledgeBaseUpdatedAt: new Date().toISOString()
        });
        // Delete the old file
        await currentFile.delete();
        return res.json({ 
          message: 'Knowledge base type and files moved successfully', 
          knowledgeBaseType, 
          url,
          filesMoved: updatedFiles.length
        });
      } else {
        // If no text file exists, just update the type and files
        await taskDb.updateTask(taskId, { 
          knowledgeBaseType,
          knowledgeBaseFiles: updatedFiles,
          knowledgeBaseUpdatedAt: new Date().toISOString()
        });
        return res.json({ 
          message: 'Knowledge base type updated', 
          knowledgeBaseType,
          filesMoved: updatedFiles.length
        });
      }
    } else {
      // If type is not changing, just return success
      return res.json({ message: 'Knowledge base type unchanged', knowledgeBaseType });
    }
  } catch (error) {
    console.error('Error updating knowledge base type:', error);
    res.status(500).json({ message: 'Failed to update knowledge base type' });
  }
});

// Get task lead list
router.get("/:taskId/lead-list", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const taskId = req.params.taskId;
    const task = await taskDb.getTaskById(taskId);

    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Check if user is admin or task owner
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Query the lead list table
    const params = {
      TableName: `${TABLE_PREFIX}AW-TaskLeadList`,
      KeyConditionExpression: 'taskId = :taskId',
      ExpressionAttributeValues: {
        ':taskId': taskId
      }
    };

    const records = await paginatedQuery(dynamodb, params);
    res.json({ records });
  } catch (error) {
    console.error('Error in getTaskLeadList:', error);
    res.status(500).json({ message: 'Error fetching lead list' });
  }
});

// Update lead list
router.put("/:taskId/lead-list", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { taskId } = req.params;
    const { records } = req.body;

    if (!Array.isArray(records)) {
      return res.status(400).json({ message: 'Records must be an array' });
    }

    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Check if user is admin or task owner
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isAdmin && task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get existing records
    const existingParams = {
      TableName: `${TABLE_PREFIX}AW-TaskLeadList`,
      KeyConditionExpression: 'taskId = :taskId',
      ExpressionAttributeValues: {
        ':taskId': taskId
      }
    };

    const existingRecords = await paginatedQuery(dynamodb, existingParams);

    // Create a map of existing records by identifier for easy lookup
    const existingRecordsMap = new Map(
      existingRecords.map(record => [record.identifier, record])
    );

    // Process each record in the request
    const updatedRecords = [];
    const now = new Date().toISOString();

    for (const record of records) {
      const identifier = record[task.leadListIdentifier];
      if (!identifier) {
        return res.status(400).json({ 
          message: `Each record must have a ${task.leadListIdentifier || 'leadListIdentifier'} field` 
        });
      }

      const existingRecord = existingRecordsMap.get(identifier);
      let updatedRecord;

      // Only update if the data has changed
      if (!existingRecord || JSON.stringify(existingRecord.data) !== JSON.stringify(record)) {
        updatedRecord = {
          taskId,
          identifier,
          data: record,
          updatedAt: now,
          ...(existingRecord ? {} : { createdAt: now })
        };

        const params = {
          TableName: `${TABLE_PREFIX}AW-TaskLeadList`,
          Item: updatedRecord
        };

        await dynamodb.put(params).promise();
      } else {
        // Use existing record if no changes
        updatedRecord = existingRecord;
      }

      updatedRecords.push(updatedRecord);
    }

    // Delete records that are no longer in the list
    const newIdentifiers = new Set(records.map(r => r[task.leadListIdentifier]));
    for (const existingRecord of existingRecords) {
      if (!newIdentifiers.has(existingRecord.identifier)) {
        await dynamodb.delete({
          TableName: `${TABLE_PREFIX}AW-TaskLeadList`,
          Key: {
            taskId,
            identifier: existingRecord.identifier
          }
        }).promise();
      }
    }

    res.json({ records: updatedRecords });
  } catch (error) {
    console.error('Error in updateLeadList:', error);
    res.status(500).json({ message: 'Error updating lead list' });
  }
});

// Common function to get executions with specific asset types
export async function getExecutionsWithAssets(
  userId: string,
  assetType: 'images' | 'videos' | 'html-reports',
  errorMessage: string,
  // ENG-2874: the html-reports read lazily backfills searchableText/reportType and
  // writes it back to the owner's records (and bills the classifier call). Only the
  // owner's own read may do that; teammate reads in the shared workspace must be
  // read-only so they never rewrite another member's result_files or incur their LLM cost.
  // ENG-2840 (W2-10): `warm: false` writes no session asset cache either (no background warm
  // of uncached sessions, no incremental cache update), so with `backfill: false` the call is
  // a pure read (search_user_assets over MCP). Default true: unchanged.
  // `sessions: false` reads only the task-run files: no agent-mode session is read at all (a caller that lists session assets another
  // way, like the MCP asset search, would otherwise pay a full scan of every uncached session's messages for nothing).
  options: { backfill?: boolean; warm?: boolean; sessions?: boolean } = {},
): Promise<Record<string, any>> {
  const backfill = options.backfill !== false;
  const warm = options.warm !== false;
  const includeSessions = options.sessions !== false;
  // Get all task executions for the user
  const allExecutions = await taskDb.getAllTaskExecutionsByUserId(userId) || [];

  // Define file filter functions for each asset type
  const fileFilters = {
    'images': (file: ResultFile) => {
      const filename = (file.filename || '').toLowerCase();
      return filename.endsWith('.jpg') ||
             filename.endsWith('.jpeg') ||
             filename.endsWith('.png') ||
             filename.endsWith('.gif') ||
             filename.endsWith('.webp') ||
             filename.endsWith('.svg');
    },
    'videos': (file: ResultFile) => {
      const filename = (file.filename || '').toLowerCase();
      return filename.endsWith('.mp4');
    },
    'html-reports': (file: ResultFile) => {
      const filename = (file.filename || '').toLowerCase();
      return filename.endsWith('.html') ||
             filename.endsWith('.htm') ||
             (file.is_html === true);
    }
  };

  const fileFilter = fileFilters[assetType];

  // Filter executions that have result_files with the specified asset type and are not archived
  const executionsWithAssets = allExecutions.filter((execution: any) => {
    if (!execution.result_files || execution.result_files.length === 0) {
      return false;
    }

    // Skip archived executions
    if (execution.archived === true) {
      return false;
    }

    // Check if any result file matches the asset type
    return execution.result_files.some(fileFilter);
  });

  // Get all non-archived tasks for the user to match with executions
  const allTasks = await taskDb.getTasksByUserId(userId);
  const nonArchivedTasks = allTasks?.filter((task: any) => task.status !== 'archived') || [];
  const taskMap = new Map(nonArchivedTasks.map((task: any) => [task.taskId, task]));

  // Group executions by taskId, but only for non-archived tasks
  const result: Record<string, any> = {};

  executionsWithAssets.forEach((execution: any) => {
    const task = taskMap.get(execution.taskId);
    const taskId = execution.taskId;

    // Only include executions from non-archived tasks
    if (task) {
      if (!result[taskId]) {
        result[taskId] = {
          taskId: taskId,
          taskName: task.name,
          createdAt: task.createdAt,
          source: 'task',
          executions: []
        };
      }

      result[taskId].executions.push({
        executionId: execution.executionId,
        startTime: execution.startTime || null,
        result_files: execution.result_files?.filter(fileFilter).map((file: ResultFile) => ({
          ...file,
          source: 'task'
        })) || []
      });
    }
  });

  // Calculate latest execution time and find latest pending/running execution for each task
  Object.keys(result).forEach(taskId => {
    const task = result[taskId];
    const executionTimes = task.executions
      .map((execution: any) => execution.startTime)
      .filter((time: string) => time !== null);

    if (executionTimes.length > 0) {
      task.latestExecutionTime = executionTimes.sort().pop(); // Get the latest time
    } else {
      task.latestExecutionTime = null;
    }

    // Find the most recent pending or running execution for this task
    const allTaskExecutions = allExecutions.filter((execution: any) => execution.taskId === taskId);
    const pendingOrRunningExecutions = allTaskExecutions.filter((execution: any) =>
      (execution.status === 'pending' || execution.status === 'running') && execution.archived !== true
    );

    if (pendingOrRunningExecutions.length > 0) {
      // Sort by startTime and get the most recent one
      const latestPendingOrRunning = pendingOrRunningExecutions.sort((a: any, b: any) =>
        new Date(b.startTime || 0).getTime() - new Date(a.startTime || 0).getTime()
      )[0];

      task.latestPendingOrRunningExecution = {
        executionId: latestPendingOrRunning.executionId,
        status: latestPendingOrRunning.status,
        startTime: latestPendingOrRunning.startTime || null
      };
    } else {
      task.latestPendingOrRunningExecution = null;
    }
  });

  // Search Agent Mode sessions for assets using incremental caching
  const chatbotDbForEnrich = new ChatbotDB();
  if (includeSessions) try {
    const chatbotDb = chatbotDbForEnrich;
    // Load sessions metadata only (no messages) — single DynamoDB query
    const agentSessions = await chatbotDb.getSessionsWithoutMessages(userId, 'agent');

    // Phase 1: Load messages in parallel batches (avoid DynamoDB throttling).
    // For html-reports: sessions without assetCache are skipped in the main path
    // (they have no known assets) and warmed in the background so future loads pick
    // them up. For images/videos we retain the original eager-scan behavior.
    const BATCH_SIZE = 15;
    const activeSessions = agentSessions.filter(s => !s.archived);

    let sessionsToScan: typeof activeSessions;

    if (assetType === 'html-reports') {
      const cachedSessions = activeSessions.filter(s => s.assetCache !== undefined && s.assetScanIndex !== undefined);
      const uncachedSessions = activeSessions.filter(s => s.assetCache === undefined || s.assetScanIndex === undefined);

      // Background-warm uncached sessions (fire-and-forget).
      // Cap at 50 per request to avoid thundering-herd on large accounts.
      const MAX_WARM_PER_REQUEST = 50;
      if (warm && uncachedSessions.length > 0) {
        const sessionsToWarm = uncachedSessions.slice(0, MAX_WARM_PER_REQUEST);
        (async () => {
          try {
            for (let i = 0; i < sessionsToWarm.length; i += BATCH_SIZE) {
              const batch = sessionsToWarm.slice(i, i + BATCH_SIZE);
              await Promise.all(batch.map(async (session) => {
                try {
                  const messages = await chatbotDb.getMessagesFromMessagesTable(session.sessionId);
                  const newAssets = scanMessagesForAssets(messages, session);
                  const cache = { images: newAssets.images, videos: newAssets.videos, htmlReports: newAssets.htmlReports };
                  const maxIndex = messages.reduce((max: number, m: any) => {
                    const idx = m.messageIndex ?? 0;
                    return idx > max ? idx : max;
                  }, 0);
                  chatbotDb.updateAssetCache(session.sessionId, cache, maxIndex + 1);
                } catch { /* non-fatal */ }
              }));
            }
          } catch { /* non-fatal */ }
        })();
      }

      sessionsToScan = cachedSessions;
    } else {
      sessionsToScan = activeSessions;
    }

    const sessionResults: Array<{ session: typeof activeSessions[0]; messages: any[]; existingCache: any }> = [];

    for (let i = 0; i < sessionsToScan.length; i += BATCH_SIZE) {
      const batch = sessionsToScan.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(batch.map(async (session) => {
        const cachedScanIndex = session.assetScanIndex ?? 0;
        const cachedMessageCount = session.messageCount ?? 0;
        const hasCache = session.assetCache !== undefined && session.assetScanIndex !== undefined;

        let messages: any[];
        let existingCache = session.assetCache || { images: [], videos: [], htmlReports: [] };

        if (hasCache && cachedMessageCount > 0 && cachedScanIndex >= cachedMessageCount) {
          messages = [];
        } else if (hasCache && cachedMessageCount === 0) {
          messages = [];
        } else if (hasCache && cachedScanIndex > 0 && cachedScanIndex < cachedMessageCount) {
          messages = await chatbotDb.getMessagesFromIndex(session.sessionId, cachedScanIndex);
        } else {
          messages = await chatbotDb.getMessagesFromMessagesTable(session.sessionId);
          existingCache = { images: [], videos: [], htmlReports: [] };
        }

        return { session, messages, existingCache };
      }));
      sessionResults.push(...batchResults);
    }

    // Phase 2: Process results sequentially (fast, no I/O)
    for (const { session, messages, existingCache } of sessionResults) {
      if (messages.length > 0) {
        const newAssets = scanMessagesForAssets(messages, session);
        existingCache.images.push(...newAssets.images);
        existingCache.videos.push(...newAssets.videos);
        existingCache.htmlReports.push(...newAssets.htmlReports);

        const maxIndex = messages.reduce((max: number, m: any) => {
          const idx = m.messageIndex ?? 0;
          return idx > max ? idx : max;
        }, 0);
        const newScanIndex = maxIndex + 1;

        if (warm) chatbotDb.updateAssetCache(session.sessionId, existingCache, newScanIndex);
      }

      const sessionKey = `agent-mode-${session.sessionId}`;

      if (assetType === 'images') {
        addCachedAssetsToResult(result, sessionKey, session, existingCache.images, 'images');
      } else if (assetType === 'videos') {
        addCachedAssetsToResult(result, sessionKey, session, existingCache.videos, 'videos');
      } else if (assetType === 'html-reports') {
        addCachedHtmlReportsToResult(result, sessionKey, session, existingCache.htmlReports, messages);
      }
    }

    // Calculate latest execution time for agent mode sessions
    Object.keys(result).forEach(key => {
      if (result[key].source === 'agent-mode') {
        const task = result[key];
        const executionTimes = task.executions
          .map((execution: any) => execution.startTime)
          .filter((time: string) => time !== null);

        task.latestExecutionTime = executionTimes.length > 0 ? executionTimes.sort().pop() : null;
        task.latestPendingOrRunningExecution = null;
      }
    });
  } catch (error) {
    console.error(`Error fetching Agent Mode ${assetType}:`, error);
  }

  // Enrich HTML report result files with searchable text content (fire-and-forget —
  // the result object is mutated in-place, but we don't block the response on it;
  // cached values are already populated so this only runs for brand-new reports).
  if (assetType === 'html-reports' && backfill) {
    // Run searchableText enrichment first (populates content used by classifier), then classify.
    enrichHtmlReportsWithSearchableText(result, chatbotDbForEnrich, userId)
      .then(() => classifyUnlabeledReports(result, chatbotDbForEnrich, userId))
      .catch(() => {/* non-fatal */});
  }

  return result;
}

/** Total time for reading one HTML report for its searchable text (ENG-2840; the old per-read idle timeout was 5 s). */
const HTML_REPORT_FETCH_TIMEOUT_MS = 15_000;
/** Largest HTML report read for its searchable text (ENG-2840; only the first 3,000 characters of text are kept). */
const HTML_REPORT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Fetch HTML content for report files that lack searchableText and attach extracted plain text.
 * Persists newly-fetched searchableText back to DynamoDB (session assetCache or task execution
 * result_files) so subsequent loads skip the S3 fetch entirely.
 * Runs concurrently (up to 10 at a time) so it doesn't block the response for long.
 */
async function enrichHtmlReportsWithSearchableText(result: Record<string, any>, chatbotDb: ChatbotDB, userId?: string): Promise<void> {
  const CONCURRENCY = 10;
  const MAX_TEXT_LENGTH = 3000;

  // Collect all result files that need enrichment, tagging each with its execution context
  const filesToEnrich: Array<{ file: any; executionId: string; sessionId?: string }> = [];
  for (const task of Object.values(result) as any[]) {
    for (const execution of task.executions || []) {
      for (const file of execution.result_files || []) {
        if (!file.searchableText && file.url && (file.is_html || (file.filename || '').toLowerCase().endsWith('.html'))) {
          filesToEnrich.push({ file, executionId: execution.executionId, sessionId: file.sessionId });
        }
      }
    }
  }

  // Process in batches
  for (let i = 0; i < filesToEnrich.length; i += CONCURRENCY) {
    const batch = filesToEnrich.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async ({ file }) => {
      try {
        // ENG-2840: a session's report URLs are scraped from chat message text, so the URL is effectively the user's choice. Only a
        // report in our own bucket is read, and only through the SSRF-guarded fetch (public address pinned, redirects re-checked, size
        // and total time bounded). Before, any URL that matched the scrape pattern was fetched with plain axios.
        if (!isS3Url(file.url)) return;
        const html = await fetchCallerUrlText(file.url, {
          tool: 'html_report_backfill',
          userId,
          maxBytes: HTML_REPORT_MAX_BYTES,
          timeoutMs: HTML_REPORT_FETCH_TIMEOUT_MS,
        });
        // Strip tags, collapse whitespace, truncate (in time linear in the input: see utils/htmlSearchableText.ts)
        file.searchableText = htmlToSearchableText(html, MAX_TEXT_LENGTH);
      } catch {
        // Non-fatal — leave searchableText absent if fetch fails
      }
    }));
  }

  // Persist newly-fetched searchableTexts back to DynamoDB so future loads skip S3 fetches.
  // Group successful enrichments by sessionId (agent-mode) or executionId (task).
  // For agent-mode sessions, cap at MAX_CACHE_PER_SESSION most-recent reports to keep
  // assetCache item size bounded; older reports are fetched live on demand.
  const MAX_CACHE_PER_SESSION = 10;
  const sessionUpdates = new Map<string, Array<{ url: string; searchableText: string; generatedAt?: string }>>();
  const executionUpdates = new Map<string, any[]>();

  for (const { file, executionId, sessionId } of filesToEnrich) {
    if (!file.searchableText) continue; // fetch failed, skip

    if (sessionId) {
      if (!sessionUpdates.has(sessionId)) sessionUpdates.set(sessionId, []);
      sessionUpdates.get(sessionId)!.push({ url: file.url, searchableText: file.searchableText, generatedAt: file.generatedAt });
    } else {
      if (!executionUpdates.has(executionId)) executionUpdates.set(executionId, []);
      executionUpdates.get(executionId)!.push(file);
    }
  }

  // Fire-and-forget persistence (non-critical, don't delay the response)
  for (const [sessionId, updates] of sessionUpdates) {
    // Keep only the most recent MAX_CACHE_PER_SESSION entries to bound item size
    const toCache = updates
      .sort((a, b) => (b.generatedAt || '').localeCompare(a.generatedAt || ''))
      .slice(0, MAX_CACHE_PER_SESSION)
      .map(({ url, searchableText }) => ({ url, searchableText }));
    chatbotDb.persistSearchableTexts(sessionId, toCache).catch(() => {/* already logged inside */});
  }
  for (const [execId, files] of executionUpdates) {
    for (const task of Object.values(result) as any[]) {
      const exec = (task.executions || []).find((e: any) => e.executionId === execId);
      if (exec) {
        taskDb.updateTaskExecutionResultFiles(execId, exec.result_files).catch(() => {/* non-critical */});
        break;
      }
    }
  }
}

/**
 * Classify HTML reports that have no reportType yet.
 * Uses the filename + cached searchableText as context for the LLM call.
 * Persists results back to DynamoDB (same lazy-backfill pattern as searchableText).
 */
async function classifyUnlabeledReports(result: Record<string, any>, chatbotDb: ChatbotDB, userId: string): Promise<void> {
  const CONCURRENCY = 5;

  const filesToClassify: Array<{ file: any; executionId: string; sessionId?: string }> = [];
  for (const task of Object.values(result) as any[]) {
    for (const execution of task.executions || []) {
      for (const file of execution.result_files || []) {
        if (!file.reportType && file.is_html) {
          filesToClassify.push({ file, executionId: execution.executionId, sessionId: file.sessionId });
        }
      }
    }
  }

  if (filesToClassify.length === 0) return;

  for (let i = 0; i < filesToClassify.length; i += CONCURRENCY) {
    const batch = filesToClassify.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async ({ file, sessionId }) => {
      try {
        // ENG-1858: these are the requesting user's reports — attribute them to that user.
        file.reportType = await classifyReport(file.filename || '', file.searchableText || '', {
          userId,
          sessionId,
          feature: 'report_classification',
        });
      } catch {
        // Non-fatal
      }
    }));
  }

  // Persist back — group by session (agent-mode) or execution (task)
  const sessionUpdates = new Map<string, Array<{ url: string; reportType: ReportType }>>();
  const executionUpdates = new Map<string, any[]>();

  for (const { file, executionId, sessionId } of filesToClassify) {
    if (!file.reportType) continue;
    if (sessionId) {
      if (!sessionUpdates.has(sessionId)) sessionUpdates.set(sessionId, []);
      sessionUpdates.get(sessionId)!.push({ url: file.url, reportType: file.reportType });
    } else {
      if (!executionUpdates.has(executionId)) executionUpdates.set(executionId, []);
      executionUpdates.get(executionId)!.push(file);
    }
  }

  for (const [sessionId, updates] of sessionUpdates) {
    chatbotDb.persistReportTypes(sessionId, updates).catch(() => {});
  }
  for (const [execId, files] of executionUpdates) {
    for (const task of Object.values(result) as any[]) {
      const exec = (task.executions || []).find((e: any) => e.executionId === execId);
      if (exec) {
        taskDb.updateTaskExecutionResultFiles(execId, exec.result_files).catch(() => {});
        break;
      }
    }
  }
}

/**
 * Add cached image/video assets to the result, applying favorites/archives/feedbacks from session.
 */
function addCachedAssetsToResult(
  result: Record<string, any>,
  sessionKey: string,
  session: ChatSession,
  assets: Array<{ url: string; filename: string; generatedAt: string }>,
  type: 'images' | 'videos'
): void {
  const urlField = type === 'images' ? 'imageUrl' : 'videoUrl';
  const executionSuffix = type === 'images' ? '-images' : '-videos';

  for (const asset of assets) {
    const isArchived = session.archives?.[asset.url] || false;
    if (isArchived) continue;

    const isFavorited = session.favorites?.[asset.url] || false;
    const feedback = session.feedbacks?.[asset.url];

    if (!result[sessionKey]) {
      result[sessionKey] = {
        taskId: sessionKey,
        taskName: session.title || 'Agent Mode Session',
        createdAt: session.createdAt,
        source: 'agent-mode',
        sessionId: session.sessionId,
        executions: []
      };
    }

    const executionId = `${session.sessionId}${executionSuffix}`;
    let execution = result[sessionKey].executions.find((exec: any) => exec.executionId === executionId);

    if (!execution) {
      execution = {
        executionId,
        startTime: asset.generatedAt,
        result_files: []
      };
      result[sessionKey].executions.push(execution);
    } else if (asset.generatedAt && (!execution.startTime || asset.generatedAt > execution.startTime)) {
      execution.startTime = asset.generatedAt;
    }

    // Avoid duplicates
    if (!execution.result_files.some((f: any) => f.url === asset.url)) {
      execution.result_files.push({
        url: asset.url,
        filename: asset.filename,
        token: '',
        source: 'agent-mode',
        sessionId: session.sessionId,
        generatedAt: asset.generatedAt,
        is_favorited: isFavorited,
        is_archived: false,
        feedback,
      });
    }
  }
}

/**
 * Add cached HTML report assets to the result, including publish status annotation.
 */
function addCachedHtmlReportsToResult(
  result: Record<string, any>,
  sessionKey: string,
  session: ChatSession,
  assets: Array<{ url: string; filename: string; generatedAt: string; searchableText?: string; reportType?: 'creative' | 'research' | 'performance' }>,
  messages: any[]
): void {
  for (const asset of assets) {
    const isArchived = session.archives?.[asset.url] || false;
    if (isArchived) continue;

    const isFavorited = session.favorites?.[asset.url] || false;
    const feedback = session.feedbacks?.[asset.url];

    if (!result[sessionKey]) {
      result[sessionKey] = {
        taskId: sessionKey,
        taskName: session.title || 'Agent Mode Session',
        createdAt: session.createdAt,
        source: 'agent-mode',
        sessionId: session.sessionId,
        executions: []
      };
    }

    const executionId = `${session.sessionId}-html`;
    let execution = result[sessionKey].executions.find((exec: any) => exec.executionId === executionId);

    if (!execution) {
      execution = {
        executionId,
        startTime: asset.generatedAt,
        result_files: []
      };
      result[sessionKey].executions.push(execution);
    } else if (asset.generatedAt && (!execution.startTime || asset.generatedAt > execution.startTime)) {
      execution.startTime = asset.generatedAt;
    }

    if (!execution.result_files.some((f: any) => f.url === asset.url)) {
      execution.result_files.push({
        url: asset.url,
        filename: asset.filename,
        token: '',
        source: 'agent-mode',
        sessionId: session.sessionId,
        generatedAt: asset.generatedAt,
        is_html: true,
        is_favorited: isFavorited,
        is_archived: false,
        feedback,
        ...(asset.searchableText ? { searchableText: asset.searchableText } : {}),
        ...(asset.reportType ? { reportType: asset.reportType } : {}),
      });
    }
  }

  // Annotate publish statuses from messages (publish_blog_article tool calls)
  if (result[sessionKey] && messages.length > 0) {
    for (const message of messages) {
      if (!message.metadata?.toolCalls) continue;
      for (const toolCall of message.metadata.toolCalls) {
        if (toolCall.name !== 'publish_blog_article') continue;
        const blogHtmlUrl = toolCall.arguments?.blog_html_url;
        if (!blogHtmlUrl) continue;

        const publishStatus = toolCall.result?.data?.status || toolCall.arguments?.status || 'draft';
        const isSuccess = toolCall.result?.success !== undefined ? toolCall.result.success : !toolCall.error;
        if (!isSuccess) continue;

        for (const execution of result[sessionKey].executions) {
          const matchingFile = execution.result_files.find((file: any) => file.url === blogHtmlUrl);
          if (matchingFile) {
            matchingFile.publishStatus = publishStatus;
            break;
          }
        }
      }
    }
  }

  // Apply session-level publish statuses (set by publish-direct button)
  if (result[sessionKey] && session.publishStatuses) {
    for (const execution of result[sessionKey].executions) {
      for (const file of execution.result_files) {
        if (session.publishStatuses[file.url] && !file.publishStatus) {
          file.publishStatus = session.publishStatuses[file.url];
        }
      }
    }
  }
}

// ENG-2874: creative library is workspace-wide. Same-org members see each
// other's assets (stamped with createdBy); users without an org see their own.
async function workspaceCallerFor(userId: string): Promise<WorkspaceCaller> {
  try {
    const user = await userDb.getUserById(userId);
    return { userId, orgId: user?.orgId || undefined };
  } catch (err) {
    console.error('[ENG-2874] getUserById failed; falling back to own assets:', err);
    return { userId };
  }
}

async function getWorkspaceExecutionsWithAssets(
  userId: string,
  assetType: 'images' | 'videos' | 'html-reports',
  errorMessage: string,
): Promise<Record<string, any>> {
  const caller = await workspaceCallerFor(userId);
  return getWorkspaceAssets(caller, {
    getOrgMembers: (orgId) => orgDb.getOrgMembers(orgId),
    fetchForUser: (memberId) =>
      getExecutionsWithAssets(memberId, assetType, errorMessage, { backfill: memberId === userId }),
  });
}

// Get all executions with images for the current user
router.get('/executions/with-images', authenticateToken, async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // ENG-2386: optional favorites/approved/limit/cursor; no params = unchanged response.
    const parsed = parseWithImagesQuery(req.query as Record<string, unknown>);
    if (parsed && 'error' in parsed) {
      return res.status(400).json({ message: parsed.error });
    }

    const result = await getWorkspaceExecutionsWithAssets(userId, 'images', 'Error getting executions with images');
    if (!parsed) {
      return res.json(result);
    }

    let approvalStatusByUrl: Record<string, string | undefined> = {};
    if (parsed.approved) {
      const members = await resolveWorkspaceMembers(await workspaceCallerFor(userId), {
        getOrgMembers: (orgId) => orgDb.getOrgMembers(orgId),
      });
      approvalStatusByUrl = await getWorkspaceApprovalStatusByUrl(members, (id) => approvalDb.getApprovalsByUserId(id));
    }
    const { tasks, nextCursor, total } = applyWithImagesQuery(result, parsed, approvalStatusByUrl);
    // Paging metadata travels in headers so the body shape stays Record<taskId, task>.
    res.setHeader('X-Total-Tasks', String(total));
    if (nextCursor !== null) res.setHeader('X-Next-Cursor', String(nextCursor));
    res.json(tasks);
  } catch (error) {
    console.error('Error getting executions with images:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Get all executions with videos for the current user
router.get('/executions/with-videos', authenticateToken, async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const result = await getWorkspaceExecutionsWithAssets(userId, 'videos', 'Error getting executions with videos');
    res.json(result);
  } catch (error) {
    console.error('Error getting executions with videos:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Get all executions with HTML reports for the current user
router.get('/executions/with-html-reports', authenticateToken, async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const result = await getWorkspaceExecutionsWithAssets(userId, 'html-reports', 'Error getting executions with HTML reports');
    res.json(buildHtmlReportsResponsePayload(result));
  } catch (error) {
    console.error('Error getting executions with HTML reports:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Manually set reportType for an HTML report file
router.post('/executions/:executionId/report-type', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { executionId } = req.params;
    const { reportUrl, reportType } = req.body;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!reportUrl || !reportType) return res.status(400).json({ message: 'reportUrl and reportType are required' });
    if (!['creative', 'research', 'performance'].includes(reportType)) {
      return res.status(400).json({ message: 'reportType must be creative, research, or performance' });
    }

    const isAgentModeHtml = executionId.endsWith('-html');
    const agentSessionId = isAgentModeHtml ? executionId.replace('-html', '') : null;

    if (agentSessionId) {
      const chatbotDb = new ChatbotDB();
      const session = await chatbotDb.getChatSession(agentSessionId);
      if (!session) return res.status(404).json({ message: 'Session not found' });
      if (session.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
        return res.status(403).json({ message: 'Not authorized' });
      }
      await chatbotDb.persistReportTypes(agentSessionId, [{ url: reportUrl, reportType }], true);
      return res.json({ success: true });
    }

    const execution = await taskDb.getTaskExecutionById(executionId);
    if (!execution) return res.status(404).json({ message: 'Execution not found' });
    if (execution.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const updatedFiles = (execution.result_files || []).map((file: ResultFile) => {
      if (file.url === reportUrl) return { ...file, reportType };
      return file;
    });

    await taskDb.updateTaskExecutionResultFiles(executionId, updatedFiles);
    return res.json({ success: true });
  } catch (error) {
    console.error('Error updating report type:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

// Toggle favorite status for an image in a task execution or agent mode session
router.post('/executions/:executionId/favorite-image', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { executionId } = req.params;
    const { imageUrl } = req.body;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!executionId || !imageUrl) {
      return res.status(400).json({ message: 'Execution ID and image URL are required' });
    }

    // Check if this is an agent mode asset (executionId pattern: ${sessionId}-images, -videos, or -html)
    const isAgentModeImage = executionId.endsWith('-images');
    const isAgentModeVideo = executionId.endsWith('-videos');
    const isAgentModeHtml = executionId.endsWith('-html');
    const isAgentModeAsset = isAgentModeImage || isAgentModeVideo || isAgentModeHtml;
    const agentSessionId = isAgentModeAsset 
      ? (isAgentModeImage
        ? executionId.replace('-images', '')
        : isAgentModeVideo
          ? executionId.replace('-videos', '')
          : executionId.replace('-html', ''))
      : null;

    if (agentSessionId) {
      // Handle agent mode image or video - update session favorites field
      const chatbotDb = new ChatbotDB();
      const session = await chatbotDb.getChatSession(agentSessionId);
      
      if (!session) {
        return res.status(404).json({ message: 'Session not found' });
      }

      // Verify the user owns this session
      if (session.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
        return res.status(403).json({ message: 'Not authorized to modify this session' });
      }

      // Update favorites field (Record<string, boolean> where key is imageUrl)
      const currentFavorites: Record<string, boolean> = session.favorites || {};
      const currentStatus = currentFavorites[imageUrl] || false;
      const newFavoriteStatus = !currentStatus;

      const updatedFavorites: Record<string, boolean> = {
        ...currentFavorites,
        [imageUrl]: newFavoriteStatus
      };

      // If unfavoriting, remove the key instead of setting to false
      if (!newFavoriteStatus) {
        delete updatedFavorites[imageUrl];
      }

      // Also update feedbacks: favoriting stores a "like" feedback, unfavoriting removes it
      const currentFeedbacks = session.feedbacks || {};
      const updatedFeedbacks = { ...currentFeedbacks };
      if (newFavoriteStatus) {
        updatedFeedbacks[imageUrl] = {
          type: 'like',
          timestamp: new Date().toISOString(),
          userId: userId!,
        };
      } else {
        delete updatedFeedbacks[imageUrl];
      }

      // Update the session with the modified favorites and feedbacks
      const params = {
        TableName: `${TABLE_PREFIX}AW-ChatSessions`,
        Key: { sessionId: agentSessionId },
        UpdateExpression: "SET favorites = :favorites, feedbacks = :feedbacks, updatedAt = :updatedAt",
        ExpressionAttributeValues: {
          ":favorites": updatedFavorites,
          ":feedbacks": updatedFeedbacks,
          ":updatedAt": new Date().toISOString()
        }
      };

      await dynamodb.update(params).promise();

      const likeFeedback = newFavoriteStatus ? updatedFeedbacks[imageUrl] : undefined;

      res.json({
        success: true,
        is_favorited: newFavoriteStatus,
        feedback: likeFeedback,
      });
      return;
    }

    // Handle regular task execution
    // Get the execution to verify ownership and get current result_files
    const execution = await taskDb.getTaskExecutionById(executionId);
    if (!execution) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    // Verify the user owns this execution
    if (execution.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this execution' });
    }

    // Find the image in result_files and toggle its favorite status + update feedback
    const updatedResultFiles = execution.result_files?.map((file: ResultFile) => {
      if (file.url === imageUrl) {
        const newFavorited = !file.is_favorited;
        return {
          ...file,
          is_favorited: newFavorited,
          feedback: newFavorited
            ? { type: 'like' as const, timestamp: new Date().toISOString(), userId: userId! }
            : undefined,
        };
      }
      return file;
    }) || [];

    // Update the execution with the modified result_files
    await taskDb.updateTaskExecution(executionId, {
      result_files: updatedResultFiles
    });

    // Find the updated file to return its new favorite status
    const updatedFile = updatedResultFiles.find((file: ResultFile) => file.url === imageUrl);

    res.json({
      success: true,
      is_favorited: updatedFile?.is_favorited || false,
      feedback: updatedFile?.feedback,
    });

  } catch (error) {
    console.error('Error toggling image favorite status:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Archive an image in a task execution or agent mode session
router.post('/executions/:executionId/archive-image', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { executionId } = req.params;
    const { imageUrl } = req.body;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!executionId || !imageUrl) {
      return res.status(400).json({ message: 'Execution ID and image URL are required' });
    }

    // Check if this is an agent mode asset (executionId pattern: ${sessionId}-images, -videos, or -html)
    const isAgentModeImage = executionId.endsWith('-images');
    const isAgentModeVideo = executionId.endsWith('-videos');
    const isAgentModeHtml = executionId.endsWith('-html');
    const isAgentModeAsset = isAgentModeImage || isAgentModeVideo || isAgentModeHtml;
    const agentSessionId = isAgentModeAsset 
      ? (isAgentModeImage
        ? executionId.replace('-images', '')
        : isAgentModeVideo
          ? executionId.replace('-videos', '')
          : executionId.replace('-html', ''))
      : null;

    if (agentSessionId) {
      // Handle agent mode image or video - update session archives field
      const chatbotDb = new ChatbotDB();
      const session = await chatbotDb.getChatSession(agentSessionId);
      
      if (!session) {
        return res.status(404).json({ message: 'Session not found' });
      }

      // Verify the user owns this session
      if (session.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
        return res.status(403).json({ message: 'Not authorized to modify this session' });
      }

      // Update archives field (Record<string, boolean> where key is imageUrl)
      const currentArchives = session.archives || {};
      const updatedArchives = {
        ...currentArchives,
        [imageUrl]: true
      };

      // Update the session with the modified archives
      const params = {
        TableName: `${TABLE_PREFIX}AW-ChatSessions`,
        Key: { sessionId: agentSessionId },
        UpdateExpression: "SET archives = :archives, updatedAt = :updatedAt",
        ExpressionAttributeValues: {
          ":archives": updatedArchives,
          ":updatedAt": new Date().toISOString()
        }
      };

      await dynamodb.update(params).promise();

      res.json({ 
        success: true, 
        message: 'Image archived successfully' 
      });
      return;
    }

    // Handle regular task execution
    // Get the execution to verify ownership and get current result_files
    const execution = await taskDb.getTaskExecutionById(executionId);
    if (!execution) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    // Verify the user owns this execution
    if (execution.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this execution' });
    }

    // Find the image in result_files and mark it as archived
    const updatedResultFiles = execution.result_files?.map((file: ResultFile) => {
      if (file.url === imageUrl) {
        return {
          ...file,
          is_archived: true
        };
      }
      return file;
    }) || [];

    // Update the execution with the modified result_files
    await taskDb.updateTaskExecution(executionId, {
      result_files: updatedResultFiles
    });

    res.json({ 
      success: true, 
      message: 'Image archived successfully' 
    });

  } catch (error) {
    console.error('Error archiving image:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Submit feedback (like/dislike with reasons) for a specific image
router.post('/executions/:executionId/image-feedback', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { executionId } = req.params;
    const { imageUrl, type, reasons, comment } = req.body;
    const userId = (req as AuthenticatedRequest).user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!executionId || !imageUrl) {
      return res.status(400).json({ message: 'Execution ID and image URL are required' });
    }

    if (!type || (type !== 'like' && type !== 'dislike')) {
      return res.status(400).json({ message: 'Invalid feedback type. Must be "like" or "dislike"' });
    }

    if (comment && comment.length > 500) {
      return res.status(400).json({ message: 'Comment too long. Maximum 500 characters' });
    }

    const feedback = {
      type: type as 'like' | 'dislike',
      reasons: type === 'dislike' && reasons?.length ? reasons : undefined,
      comment: comment || undefined,
      timestamp: new Date().toISOString(),
      userId,
    };

    // Check if this is an agent mode asset
    const isAgentModeImage = executionId.endsWith('-images');
    const isAgentModeVideo = executionId.endsWith('-videos');
    const isAgentModeHtml = executionId.endsWith('-html');
    const isAgentModeAsset = isAgentModeImage || isAgentModeVideo || isAgentModeHtml;
    const agentSessionId = isAgentModeAsset
      ? (isAgentModeImage
        ? executionId.replace('-images', '')
        : isAgentModeVideo
          ? executionId.replace('-videos', '')
          : executionId.replace('-html', ''))
      : null;

    if (agentSessionId) {
      const chatbotDb = new ChatbotDB();
      const session = await chatbotDb.getChatSession(agentSessionId);

      if (!session) {
        return res.status(404).json({ message: 'Session not found' });
      }

      if (session.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
        return res.status(403).json({ message: 'Not authorized to modify this session' });
      }

      // Store feedback in session.feedbacks
      const currentFeedbacks = session.feedbacks || {};
      const updatedFeedbacks = {
        ...currentFeedbacks,
        [imageUrl]: feedback,
      };

      const params = {
        TableName: `${TABLE_PREFIX}AW-ChatSessions`,
        Key: { sessionId: agentSessionId },
        UpdateExpression: "SET feedbacks = :feedbacks, updatedAt = :updatedAt",
        ExpressionAttributeValues: {
          ":feedbacks": updatedFeedbacks,
          ":updatedAt": new Date().toISOString()
        }
      };
      await dynamodb.update(params).promise();

      // If dislike, inject a system message into the session for Emma to learn
      if (type === 'dislike') {
        const filename = imageUrl.split('/').pop() || 'image';
        const reasonsText = reasons?.length ? reasons.join(', ') : 'No specific reasons';
        const commentText = comment ? ` Comment: "${comment}".` : '';
        const systemContent = `[Image Feedback] The user disliked the image "${filename}". Reasons: ${reasonsText}.${commentText} Please take this feedback into account for future image generations.`;

        try {
          await chatbotDb.addMessageToSession(agentSessionId, {
            role: 'system',
            content: systemContent,
            metadata: {
              timestamp: new Date().toISOString(),
              isContextMessage: true,
            },
          });
        } catch (msgError: any) {
          // Don't fail the whole request if system message fails (e.g. session at message limit)
          console.warn('Failed to inject image feedback system message:', msgError.message);
        }
      }

      res.json({ success: true, feedback });
      return;
    }

    // Handle regular task execution
    const execution = await taskDb.getTaskExecutionById(executionId);
    if (!execution) {
      return res.status(404).json({ message: 'Execution not found' });
    }

    if (execution.userId !== userId && !(req as AuthenticatedRequest).user?.isAdmin) {
      return res.status(403).json({ message: 'Not authorized to modify this execution' });
    }

    const updatedResultFiles = execution.result_files?.map((file: ResultFile) => {
      if (file.url === imageUrl) {
        return { ...file, feedback };
      }
      return file;
    }) || [];

    await taskDb.updateTaskExecution(executionId, {
      result_files: updatedResultFiles,
    });

    res.json({ success: true, feedback });

  } catch (error) {
    console.error('Error submitting image feedback:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

export default router;
