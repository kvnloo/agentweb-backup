import { dynamodb } from '../config/aws';
import { ResendWebhookEvent } from './webhookService';
import { TABLE_PREFIX } from '../config/constants';
const TABLE_NAME = `${TABLE_PREFIX}AW-EmailEvents`;

export interface EmailEvent {
  eventId: string;
  emailId: string;
  emailDomain: string;
  eventType: string;
  createdAt: string;
  data: ResendWebhookEvent['data'];
  processedAt: string;
  leadEmail?: string; // Optional, extracted based on event type
  emailContent?: {
    html?: string;
    text?: string;
    headers?: Record<string, string>;
  }; // Optional, cached email content (truncated to 10k chars if needed)
  // ENG-720: set true when an email.bounced event is recorded before the hard-bounce
  // account flag has durably persisted. A Resend retry of the same event would
  // otherwise be swallowed by the eventId dedup guard and the flag write never
  // retried. Cleared once handleHardBounceRecipients succeeds for this event.
  hardBounceFlagPending?: boolean;
  /**
   * ENG-3401 (AR), email.received only: what dripInboundReplyClassifier made of the message's headers, subject and text, written after the webhook was
   * answered. Absent until then, and for good when the message could not be read: an event without it counts as a reply (dripEngagementExit).
   */
  replyClass?: 'human' | 'auto_reply' | 'bounce' | 'receipt' | 'unknown';
  replySignals?: string[];
  classifierVersion?: string;
  /**
   * ENG-3401 (AR), replyClass 'bounce' only: what the delivery report says about whom (Opslane run 3279 P2). `kind` as the connected-mailbox bounce
   * reader reads it (hard, policy, soft, unknown); `recipients`: the addresses it names as failed (Final-Recipient, X-Failed-Recipients), lower-cased, at
   * most 10, empty when it names none. Absent on a verdict written before this, or when the report could not be read: read as an unknown report.
   */
  replyBounce?: ReplyBounce;
}

export interface ReplyBounce {
  kind: 'hard' | 'policy' | 'soft' | 'unknown';
  recipients: string[];
}

class EmailEventsDb {
  /**
   * Extract email address from email string
   * Handles formats like "Name <email@domain.com>" or "email@domain.com"
   */
  private extractEmailAddress(email: string): string {
    // Extract email from "Name <email@domain.com>" format
    const match = email.match(/<([^>]+)>/);
    if (match) {
      return match[1].toLowerCase().trim();
    }
    
    // If no angle brackets, assume the whole string is an email
    return email.split(' ').pop()?.toLowerCase().trim() || email.toLowerCase().trim();
  }

  /**
   * Extract leadEmail from event data based on event type
   */
  private extractLeadEmail(event: ResendWebhookEvent): string | null {
    if (!event.data) {
      return null;
    }

    // For email.received events, leadEmail is the sender (from field)
    if (event.type === 'email.received') {
      const from = event.data.from;
      if (!from) {
        return null;
      }
      return this.extractEmailAddress(from);
    } else {
      // For all other events (delivered, opened, clicked, etc.), leadEmail is the recipient (to field)
      const to = event.data.to;
      if (!to) {
        return null;
      }
      
      // Handle both array and string formats
      const recipient = Array.isArray(to) ? to[0] : to;
      if (!recipient) {
        return null;
      }
      
      return this.extractEmailAddress(recipient);
    }
  }

  async addEmailEvent(event: ResendWebhookEvent, emailDomain: string, eventId: string, overrideLeadEmail?: string, hardBounceFlagPending?: boolean): Promise<EmailEvent> {
    const processedAt = new Date().toISOString();

    // Extract leadEmail based on event type, or use override if provided
    const leadEmail = overrideLeadEmail || this.extractLeadEmail(event);

    const emailEvent: EmailEvent = {
      eventId,
      emailId: event.data.email_id,
      emailDomain,
      eventType: event.type,
      createdAt: event.created_at,
      data: event.data,
      processedAt,
      ...(leadEmail && { leadEmail }), // Only include leadEmail if it was successfully extracted
      ...(hardBounceFlagPending && { hardBounceFlagPending })
    };

    const params = {
      TableName: TABLE_NAME,
      Item: emailEvent,
      // ENG-720: claim the eventId atomically so two concurrent deliveries of
      // the same webhook can't both pass the caller's existence check and
      // both run bounce-flag processing — the loser gets a conditional-check
      // failure instead of silently overwriting the winner's row.
      ConditionExpression: 'attribute_not_exists(eventId)'
    };

    try {
      await dynamodb.put(params).promise();
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') {
        const duplicateError: any = new Error(`Duplicate eventId: ${eventId}`);
        duplicateError.isDuplicateEventId = true;
        throw duplicateError;
      }
      throw error;
    }

    return emailEvent;
  }

  /**
   * Batch add multiple email events
   * Uses DynamoDB batchWrite for better performance (up to 25 items at a time)
   */
  async addEmailEvents(events: Array<{
    event: ResendWebhookEvent;
    emailDomain: string;
    eventId: string;
    overrideLeadEmail?: string;
  }>): Promise<{ successCount: number; failedCount: number }> {
    const processedAt = new Date().toISOString();
    let successCount = 0;
    let failedCount = 0;

    // Process in batches of 25 (DynamoDB limit)
    const batchSize = 25;
    for (let i = 0; i < events.length; i += batchSize) {
      const batch = events.slice(i, i + batchSize);

      const emailEvents = batch.map(({ event, emailDomain, eventId, overrideLeadEmail }) => {
        const leadEmail = overrideLeadEmail || this.extractLeadEmail(event);

        return {
          eventId,
          emailId: event.data.email_id,
          emailDomain,
          eventType: event.type,
          createdAt: event.created_at,
          data: event.data,
          processedAt,
          ...(leadEmail && { leadEmail })
        };
      });

      const params = {
        RequestItems: {
          [TABLE_NAME]: emailEvents.map(event => ({
            PutRequest: {
              Item: event
            }
          }))
        }
      };

      try {
        let result = await dynamodb.batchWrite(params).promise();
        let unprocessedItems = result.UnprocessedItems?.[TABLE_NAME] || [];

        // Retry unprocessed items with exponential backoff
        let retries = 0;
        const maxRetries = 3;

        while (unprocessedItems.length > 0 && retries < maxRetries) {
          retries++;
          const backoffMs = Math.min(1000 * Math.pow(2, retries - 1), 5000); // 1s, 2s, 4s max

          console.log(`Retrying ${unprocessedItems.length} unprocessed items (attempt ${retries}/${maxRetries})...`);
          await new Promise(resolve => setTimeout(resolve, backoffMs));

          const retryParams = {
            RequestItems: {
              [TABLE_NAME]: unprocessedItems
            }
          };

          result = await dynamodb.batchWrite(retryParams).promise();
          unprocessedItems = result.UnprocessedItems?.[TABLE_NAME] || [];
        }

        // Count final results
        const finalUnprocessedCount = unprocessedItems.length;
        successCount += batch.length - finalUnprocessedCount;
        failedCount += finalUnprocessedCount;

        if (finalUnprocessedCount > 0) {
          console.warn(`Batch write had ${finalUnprocessedCount} unprocessed items after ${retries} retries`);
        }
      } catch (error) {
        console.error('Batch write error:', error);
        failedCount += batch.length;
      }
    }

    return { successCount, failedCount };
  }

  async updateEmailEventContent(eventId: string, emailContent: {
    html?: string;
    text?: string;
    headers?: Record<string, string>;
  }): Promise<void> {
    // Truncate content to 10k characters if needed
    const truncatedContent = {
      html: emailContent.html && emailContent.html.length > 10000 
        ? emailContent.html.substring(0, 10000) + '... [truncated]'
        : emailContent.html,
      text: emailContent.text && emailContent.text.length > 10000 
        ? emailContent.text.substring(0, 10000) + '... [truncated]'
        : emailContent.text,
      headers: emailContent.headers
    };

    const params = {
      TableName: TABLE_NAME,
      Key: {
        eventId
      },
      UpdateExpression: 'SET emailContent = :emailContent',
      ExpressionAttributeValues: {
        ':emailContent': truncatedContent
      }
    };

    await dynamodb.update(params).promise();
  }

  /** ENG-3401 (AR): store the reply classifier's verdict on a received email's event. Only an existing event is updated (never creates a row). */
  async setReplyClass(
    eventId: string,
    verdict: { cls: NonNullable<EmailEvent['replyClass']>; signals: string[]; classifierVersion: string },
    bounce?: ReplyBounce,
  ): Promise<void> {
    await dynamodb.update({
      TableName: TABLE_NAME,
      Key: { eventId },
      UpdateExpression: `SET replyClass = :c, replySignals = :s, classifierVersion = :v${bounce ? ', replyBounce = :b' : ''}`,
      ConditionExpression: 'attribute_exists(eventId)',
      ExpressionAttributeValues: {
        ':c': verdict.cls, ':s': verdict.signals.slice(0, 20), ':v': verdict.classifierVersion,
        ...(bounce ? { ':b': { kind: bounce.kind, recipients: bounce.recipients.slice(0, 10) } } : {}),
      },
    }).promise();
  }

  async getEventsByEmailId(emailId: string): Promise<EmailEvent[]> {
    const allItems: EmailEvent[] = [];
    let lastEvaluatedKey: any = undefined;

    do {
      const params: any = {
        TableName: TABLE_NAME,
        IndexName: 'EmailIdIndex',
        KeyConditionExpression: 'emailId = :emailId',
        ExpressionAttributeValues: {
          ':emailId': emailId
        }
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      
      if (result.Items) {
        allItems.push(...(result.Items as EmailEvent[]));
      }
      
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    return allItems;
  }

  async getEventsByEmailDomain(emailDomain: string): Promise<EmailEvent[]> {
    const allItems: EmailEvent[] = [];
    let lastEvaluatedKey: any = undefined;

    do {
      const params: any = {
        TableName: TABLE_NAME,
        IndexName: 'EmailDomainIndex',
        KeyConditionExpression: 'emailDomain = :emailDomain',
        ExpressionAttributeValues: {
          ':emailDomain': emailDomain
        }
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      
      if (result.Items) {
        allItems.push(...(result.Items as EmailEvent[]));
      }
      
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    return allItems;
  }

  /**
   * Get events by email domain and lead email.
   * Uses the EmailDomainLeadEmailIndex composite GSI for efficient querying.
   * 
   * @param emailDomain The email domain to query
   * @param leadEmail The lead email to filter by (case-insensitive, should be normalized)
   * @returns Filtered email events
   */
  async getEventsByEmailDomainAndLeadEmail(emailDomain: string, leadEmail: string): Promise<EmailEvent[]> {
    const allItems: EmailEvent[] = [];
    let lastEvaluatedKey: any = undefined;
    const normalizedLeadEmail = leadEmail.toLowerCase();

    do {
      const params: any = {
        TableName: TABLE_NAME,
        IndexName: 'EmailDomainLeadEmailIndex',
        KeyConditionExpression: 'emailDomain = :emailDomain AND leadEmail = :leadEmail',
        ExpressionAttributeValues: {
          ':emailDomain': emailDomain,
          ':leadEmail': normalizedLeadEmail
        }
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      
      if (result.Items) {
        allItems.push(...(result.Items as EmailEvent[]));
      }
      
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    return allItems;
  }

  async getEventById(eventId: string): Promise<EmailEvent | null> {
    const params = {
      TableName: TABLE_NAME,
      Key: {
        eventId
      }
    };

    const result = await dynamodb.get(params).promise();
    return result.Item as EmailEvent || null;
  }

  async eventExists(eventId: string): Promise<boolean> {
    const event = await this.getEventById(eventId);
    return event !== null;
  }

  /**
   * ENG-720: clear the hardBounceFlagPending marker once the account flag
   * write has durably succeeded for this event, so a later duplicate delivery
   * of the same eventId is recognized as fully handled.
   */
  async clearHardBounceFlagPending(eventId: string): Promise<void> {
    const params = {
      TableName: TABLE_NAME,
      Key: {
        eventId
      },
      UpdateExpression: 'REMOVE hardBounceFlagPending'
    };

    await dynamodb.update(params).promise();
  }

  /**
   * Upsert a LinkedIn message as an engagement event.
   * Uses 'linkedin_msg_{messageId}' as eventId for idempotent upserts.
   * emailDomain should be 'linkedin-{listId}', leadEmail should be the normalized LinkedIn profile URL.
   */
  async addLinkedInMessageEvent(params: {
    eventId: string;
    emailDomain: string;
    leadEmail: string;
    eventType: 'linkedin.message.sent' | 'linkedin.message.received' | 'linkedin.inmail.sent';
    text: string | null;
    timestamp: string;
    senderId: string;
    messageProviderId: string;
  }): Promise<void> {
    const item = {
      eventId: params.eventId,
      // emailId is a GSI key — DynamoDB rejects empty strings; fall back to eventId
      emailId: params.messageProviderId || params.eventId,
      emailDomain: params.emailDomain,
      eventType: params.eventType,
      createdAt: params.timestamp,
      processedAt: new Date().toISOString(),
      leadEmail: params.leadEmail,
      data: {
        text: params.text,
        sender_id: params.senderId,
      } as any,
    };

    await dynamodb.put({ TableName: TABLE_NAME, Item: item }).promise();
  }

  /**
   * Persist a sent Twitter/X tweet or DM to AW-EmailEvents for CRM engagement
   * history. Mirrors addLinkedInMessageEvent; domain is `twitter-{listId}`.
   */
  async addTwitterMessageEvent(params: {
    eventId: string;
    emailDomain: string;
    leadEmail: string;
    eventType: 'twitter.tweet.sent' | 'twitter.dm.sent';
    text: string | null;
    timestamp: string;
    senderId: string;
    messageProviderId: string;
  }): Promise<void> {
    const item = {
      eventId: params.eventId,
      // emailId is a GSI key — DynamoDB rejects empty strings; fall back to eventId
      emailId: params.messageProviderId || params.eventId,
      emailDomain: params.emailDomain,
      eventType: params.eventType,
      createdAt: params.timestamp,
      processedAt: new Date().toISOString(),
      leadEmail: params.leadEmail,
      data: {
        text: params.text,
        sender_id: params.senderId,
      } as any,
    };

    await dynamodb.put({ TableName: TABLE_NAME, Item: item }).promise();
  }

}

export const emailEventsDb = new EmailEventsDb();
