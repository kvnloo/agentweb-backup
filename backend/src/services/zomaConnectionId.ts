import { createHash } from 'crypto';

/**
 * The stable id of one signed-in connection: this account with this OAuth client, or this account's device setup.
 * An OAuth grant has no id of its own (its rows are keyed by token hashes that change at every refresh), and usage
 * rows carry the account and the client, so the id is made from those two. The same value goes out when the
 * connection is first authorized and with each day's usage. It is a one-way hash: no token goes into it.
 */
export type ZomaConnection = { userId: string; clientId?: string };
/** Usage rows of device-setup credentials name no client; an account's device setups count as one connection. */
export const ZOMA_DEVICE_CONNECTION = 'device';

export function zomaConnectionId({ userId, clientId }: ZomaConnection): string {
  return `conn_${createHash('sha256').update(`zoma-connection\n${userId}\n${clientId || ZOMA_DEVICE_CONNECTION}`).digest('hex').slice(0, 40)}`;
}
