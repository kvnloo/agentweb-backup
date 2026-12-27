/**
 * ENG-3401: a step's sender setting as kept on a held-step note (`configuredAll`). Never an empty string ('' is the default sender), so it can be compared in a
 * list. Its own module so that the drip worker and dripSequenceDb share it without the worker's tests, which replace dripSequenceDb, losing it.
 */
export function heldSenderSetting(configured: string): string {
  return `sender:${configured}`;
}
