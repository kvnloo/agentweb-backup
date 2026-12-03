/**
 * ENG-2840: a delegate token is checked at the socket handshake, but the socket then stays open: it stays in the customer's room, and live
 * voice acts on the principal resolved back then. These ask again, before a voice call is started or typed into and once a minute while the
 * socket is open. A person's own socket and a share-link socket are not delegate sockets, and nothing here touches them.
 */
import type { Socket } from 'socket.io';
import { delegateTokenStanding } from '../middleware/auth';

export const DELEGATE_SOCKET_RECHECK_MS = 60_000;

const isDelegateSocket = (socket: Socket): boolean => !!socket.data.user?.delegateAccess;

const standingOf = (socket: Socket) => delegateTokenStanding(String(socket.handshake.auth.token));

/** Disconnecting takes the socket out of its rooms, and the disconnect handlers end its voice calls. */
function dropDelegateSocket(socket: Socket): void {
  console.warn(`[delegateSocket] support access has ended; dropping socket ${socket.id}`);
  socket.disconnect(true);
}

/**
 * For a voice event that starts or feeds a call: whether it may go on. When a delegate socket may not, the client is told why, and on a
 * definite refusal the socket is dropped.
 */
export async function confirmDelegateVoiceEvent(socket: Socket, sessionId: string, superseded?: AbortSignal): Promise<boolean> {
  if (!isDelegateSocket(socket)) return true;
  const standing = await standingOf(socket);
  if (standing === 'stands') return true;
  // A start the client has since replaced or stopped has nobody to tell that its check failed.
  if (standing === 'unchecked' && superseded?.aborted) return false;
  socket.emit('live:error', {
    sessionId,
    error: standing === 'refused' ? 'Support access has ended' : 'Support access could not be checked. Please try again.',
  });
  if (standing === 'refused') dropDelegateSocket(socket);
  return false;
}

/** Re-checks an open delegate socket until it disconnects. Only a definite refusal drops it: a failed account read is not one. */
export function watchDelegateSocket(socket: Socket): void {
  if (!isDelegateSocket(socket)) return;
  // Each tick asks afresh, so a read that never comes back cannot stop a later tick from seeing that the token expired.
  const timer = setInterval(async () => {
    if ((await standingOf(socket)) === 'refused' && socket.connected) dropDelegateSocket(socket);
  }, DELEGATE_SOCKET_RECHECK_MS);
  timer.unref();
  socket.once('disconnect', () => clearInterval(timer));
}
