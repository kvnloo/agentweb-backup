/**
 * An opt-out from ZOMA ad measurement, by account email: deletes the stored site visit and anything not yet sent to Meta.
 *   npx ts-node src/scripts/zoma-forget-ad-visit.ts person@example.com
 */
import { userDb } from '../services/db';
import { forgetAdVisit } from '../services/zomaAdEvents';

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error('Give the account email.');
  const user = await userDb.getUserByEmail(email);
  if (!user) throw new Error('No account has that email.');
  console.log((await forgetAdVisit(user.userId)) ? 'Deleted. Nothing further will be sent to Meta for this account.' : 'No site visit is linked to this account.');
}
main().then(() => process.exit(0), (error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
