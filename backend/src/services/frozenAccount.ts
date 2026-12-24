import { isEvaluationUser } from './evaluationPolicy';

/**
 * ENG-3617: true when an admin froze this account (`isActive: false`). The portal checks this at login; every credential an agent holds
 * (OAuth tokens, `aw_` keys, `zoma_` tokens) must check it on each use, because those outlive the login.
 *
 * Throws when the account can't be read, so that a storage error is never answered as a sign-out. An account that isn't found is not
 * "frozen": the index this reads can lag behind a sign-up. Evaluation accounts have their own check (requireActiveEvaluation).
 */
export async function isAccountFrozen(userId: string): Promise<boolean> {
  if (isEvaluationUser(userId)) return false;
  const { userDb } = await import('./db');
  const user = await userDb.getUserById(userId);
  return user?.isActive === false;
}
