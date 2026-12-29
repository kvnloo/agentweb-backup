/**
 * ENG-3389: the Zoma device setup's own answers (ref, and how the assistant chose Zoma) for the
 * signup the consent page attributes.
 *
 * The consent decision writes the write-once signup before the device callback runs, and the
 * device callback is where the choice used to arrive, so the choice was always rejected as a
 * second attribution. The consent decision now reads the device itself.
 *
 * Binding: the device flow sends a `state` that names its device id and a PKCE challenge derived from that
 * device's verifier, which never leaves the server. Only an authorization carrying both belongs
 * to that device; anything else gets nothing and the signup is written as before.
 */
import crypto from 'crypto';
import { DynamoZomaDeviceStore, type ZomaDeviceStore } from './zomaDeviceStore';
import { signInStateDevice } from './zomaConnectConfirm';
import { validateChoice, validateRef } from '../services/journeyAttribution';

let defaultStore: Pick<ZomaDeviceStore, 'getDevice'> | undefined;

export async function zomaDeviceSignupAnswers(
  state: unknown,
  codeChallenge: unknown,
  store: Pick<ZomaDeviceStore, 'getDevice'> = (defaultStore ??= new DynamoZomaDeviceStore()),
): Promise<{ ref?: string; choice?: string }> {
  const deviceId = signInStateDevice(state);
  if (!deviceId || typeof codeChallenge !== 'string' || !codeChallenge) return {};
  const device = await store.getDevice(deviceId);
  if (!device || typeof device.pkceVerifier !== 'string' || !device.pkceVerifier) return {};
  const expected = Buffer.from(crypto.createHash('sha256').update(device.pkceVerifier).digest('base64url'));
  const given = Buffer.from(codeChallenge);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return {};
  const ref = validateRef(device.ref);
  const choice = validateChoice(device.chose);
  return { ...(ref ? { ref } : {}), ...(choice ? { choice } : {}) };
}
