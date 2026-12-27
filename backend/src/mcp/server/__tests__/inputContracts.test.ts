import { buildKbListQuery } from '../knowledgeBaseParams';
import { toMcpElicitation } from '../workPlanInputElicitation';
import {
  buildWorkPlanInputRequest, resolveWorkPlanInputAnswer, WorkPlanInputRequestError,
} from '../../../services/agentMode/core/workPlanInputRequest';

describe('work plan form boundary', () => {
  const input = {
    requestId: 'r', stepCount: 1, title: 'Plan', prompt: '  Choose  ',
    fields: [{ id: 'go', label: 'Proceed', type: 'boolean' as const, required: true },
      { id: 'count', label: 'Count', type: 'number' as const, minimum: 0, defaultValue: 0 }],
  };
  const request = buildWorkPlanInputRequest(input);
  it('keeps zero constraints and requires only the mandatory answer', () => {
    expect(toMcpElicitation(request)).toMatchObject({
      message: 'Choose', requestedSchema: {
        required: ['go'], properties: { count: { minimum: 0, default: 0 } },
      },
    });
  });
  it.each([{}, { go: 'false' }, { go: true, count: -1 }])('rejects %j without consuming the request', values => {
    expect(() => resolveWorkPlanInputAnswer(request, values, request.createdAt)).toThrow(WorkPlanInputRequestError);
    expect(request.status).toBe('awaiting');
  });
  it('rejects missing fields before serialization', () => {
    expect(() => buildWorkPlanInputRequest({ ...input, fields: [] })).toThrow(WorkPlanInputRequestError);
  });
});

describe('knowledge base list filters', () => {
  it('normalizes inclusive bounds and optional filters', () => {
    expect(buildKbListQuery({ limit: ' 01000 ', offset: 100000, kb_type: ' Private ' }))
      .toEqual({ limit: '1000', offset: '100000', kb_type: 'private' });
    expect(buildKbListQuery(undefined)).toEqual({});
  });
  it.each([
    { limit: 1001 }, { offset: 100001 }, { limit: true }, { offset: -1 }, { kb_type: ['private'] },
    { modified_after: '2026-02-29' }, { modified_before: '2026-01-01', modified_after: '2026-01-02' },
  ])('rejects invalid filters %j', args => {
    expect(() => buildKbListQuery(args)).toThrow(/^list_knowledge_bases:/);
  });
});
