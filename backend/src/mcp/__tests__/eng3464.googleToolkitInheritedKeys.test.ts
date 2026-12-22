/**
 * ENG-3464 — the Google toolkit surface check must treat inherited object keys
 * (constructor, toString, __proto__, hasOwnProperty) as unknown entities: a
 * MetaToolkitRefusal from assertGoogleToolkitCall, and false from the write
 * predicates, never a TypeError. Mocks only; nothing reaches Google.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn(() => { throw new Error('live Google call in a unit test'); }),
  handleCallGoogleAdsReportingApi: jest.fn(() => { throw new Error('live Google call in a unit test'); }),
}));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import {
  GOOGLE_DIRECT_WRITES, GOOGLE_GUARDED_WRITES, GOOGLE_READ_ACTIONS,
  assertGoogleToolkitCall, isGoogleGuardedWrite, isGoogleToolkitWrite,
} from '../googleToolkitManifest';
import { MetaToolkitRefusal } from '../metaToolkitErrors';

const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
const ACTIONS = ['LIST', 'SEARCH', 'CREATE', 'UPDATE', 'ADD', 'ADD_NEGATIVE', 'REMOVE', 'UPLOAD'];
const API = 'call_google_ads_api';

describe('ENG-3464 inherited entity_type keys', () => {
  it.each(INHERITED)('assertGoogleToolkitCall refuses entity_type=%s with MetaToolkitRefusal', (entity) => {
    for (const action of ACTIONS) {
      expect(() => assertGoogleToolkitCall(API, { entity_type: entity, action })).toThrow(MetaToolkitRefusal);
    }
  });

  it.each(INHERITED)('write predicates return false for entity_type=%s', (entity) => {
    for (const action of ACTIONS) {
      expect(isGoogleGuardedWrite(API, { entity_type: entity, action })).toBe(false);
      expect(isGoogleToolkitWrite(API, { entity_type: entity, action })).toBe(false);
    }
  });

  it('accepts exactly the pairs in the tables and refuses every other known pair', () => {
    const entities = new Set([...Object.keys(GOOGLE_READ_ACTIONS), ...Object.keys(GOOGLE_GUARDED_WRITES), ...Object.keys(GOOGLE_DIRECT_WRITES)]);
    for (const entity of entities) {
      for (const action of ACTIONS) {
        const allowed = [GOOGLE_READ_ACTIONS, GOOGLE_GUARDED_WRITES, GOOGLE_DIRECT_WRITES]
          .some((t) => (t[entity] ?? []).includes(action));
        const call = () => assertGoogleToolkitCall(API, { entity_type: entity, action });
        if (allowed) expect(call).not.toThrow();
        else expect(call).toThrow(MetaToolkitRefusal);
        expect(isGoogleGuardedWrite(API, { entity_type: entity, action })).toBe((GOOGLE_GUARDED_WRITES[entity] ?? []).includes(action));
      }
    }
  });
});
