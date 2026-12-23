import net from 'net';

/** How long one address of a host gets to accept a connection. */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2000;

/**
 * ENG-3613: for a host with IPv4 and IPv6 addresses, Node gives each address 250 ms to connect. Our servers have no
 * IPv6 route, so a slow moment on the network, or 250 ms of our own process being busy, failed calls to hosts that
 * were up. An address without a route still fails at once, so this does not slow down the normal case.
 */
export function allowSlowConnects(): void {
  net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
}
