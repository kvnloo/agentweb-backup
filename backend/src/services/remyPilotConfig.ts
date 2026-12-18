import { z } from 'zod';
import { REMY_PROACTIVE_ACTION_CLASSES } from './remyCsmActionPolicy';

const binding = z.string().trim().min(1).regex(/^[^*\s]+$/);
const pilot = z.object({
  orgId: binding,
  channelId: binding,
  postApprovalEnabled: z.boolean().default(false),
  postApprovalAllowedActions: z.array(z.enum(REMY_PROACTIVE_ACTION_CLASSES)),
}).strict();

export function validateRemyPilotConfig(raw: unknown) {
  try {
    const result = pilot.safeParse(raw);
    if (result.success) return { valid: true, config: result.data } as const;
    return { valid: false, errors: result.error.issues } as const;
  } catch {
    // Non-JSON objects can throw during property access.
    return { valid: false, errors: [{ code: 'unreadable_config', path: [] }] } as const;
  }
}
