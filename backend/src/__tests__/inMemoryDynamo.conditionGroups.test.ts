/**
 * ENG-3261: the in-memory DynamoDB reads a ConditionExpression as DynamoDB does: AND binds tighter than OR, the keywords in any case, and a group in
 * parentheses (at any depth, holding AND or OR) is one operand. A guarded drip write sends `(guard) AND (its own condition)`: before, every AND was split
 * first, also one inside a group, and such a write threw instead of being judged.
 */
import { InMemoryDynamo } from './helpers/inMemoryDynamo';

const fake = () => {
  const f = new InMemoryDynamo({ T: { hash: 'id' } });
  f.seed('T', { id: 'r', a: 1, b: 2, c: 3 });
  return f;
};

/** True when the write under `condition` went through, false when the condition refused it. */
const holds = async (condition: string, values: Record<string, unknown> = {}): Promise<boolean> => {
  const f = fake();
  try {
    await new (f.documentClient as any)().update({
      TableName: 'T', Key: { id: 'r' }, UpdateExpression: 'SET done = :yes', ConditionExpression: condition,
      ExpressionAttributeValues: { ':yes': true, ':one': 1, ':two': 2, ':three': 3, ':nine': 9, ...values },
    }).promise();
    return true;
  } catch (err: any) {
    if (err?.code === 'ConditionalCheckFailedException') return false;
    throw err;
  }
};

describe('InMemoryDynamo condition groups', () => {
  it.each([
    ['a group holding AND, ANDed with another', '(a = :one AND b = :two) AND (c = :three)', true],
    ['the same, one side false', '(a = :one AND b = :two) AND (c = :nine)', false],
    ['a group holding AND, ANDed with a group holding OR', '(a = :one AND b = :two) AND (c = :nine OR c = :three)', true],
    ['a false guard group cannot be escaped by an OR in the other group', '(a = :nine AND b = :two) AND (c = :nine OR c = :three)', false],
    ['lowercase keywords', '(a = :nine and b = :two) and (c = :nine or c = :three)', false],
    ['lowercase or, true side', 'a = :nine or b = :two', true],
    ['AND binds tighter than OR (true OR false-and)', 'a = :one OR b = :nine AND c = :nine', true],
    ['AND binds tighter than OR (false OR true-and)', 'a = :nine OR b = :two AND c = :three', true],
    ['AND binds tighter than OR (false-and OR false)', 'a = :one AND b = :nine OR c = :nine', false],
    ['nested groups', '((a = :one) AND ((b = :nine) OR (c = :three)))', true],
    ['a function inside a group', '(attribute_not_exists(z) OR z = :one) AND a = :one', true],
    ['two groups side by side are not one group', '(a = :nine) OR (b = :two)', true],
  ])('%s', async (_label, condition, expected) => {
    expect(await holds(condition)).toBe(expected);
  });

  it('a form it does not know still throws, also inside a group', async () => {
    await expect(holds('(a BETWEEN :one AND :three)')).rejects.toThrow(/unsupported ConditionExpression clause/);
  });
});
